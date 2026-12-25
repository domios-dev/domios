import { AudioLines } from "lucide-react";
import { authoredCause } from "../../lib/describeError";
import { useAgentDescriptor } from "../../lib/useAgentDescriptor";
import { composerAttachmentError } from "./composerAttachmentAdmission";
import { useLatestCallback } from "../../hooks/useLatestCallback";
import { useConfig } from "../../hooks/useConfig";
import { attachmentKindForPath, formatAttachmentMarker, type ChatSessionIntent } from "@codeterm/chat-core";
import { canSendDelayedMessage, keepHeldEmpty, sendCurrentDelayedMessage } from "./delayedMessageModel";
import { TERMINAL_VIEWER_RECONNECTED_EVENT } from "../../lib/terminalViewerEvents";
import { onResync } from "../../lib/resync";
import { createDelayedMessageFeed } from "./delayedMessageFeed";
import {ProviderCapabilityBadge} from "./ProviderCapabilityBadge";
import { cachedSlashCommands, slashCommandsEqual } from "../../lib/providerCapabilities";
import { memo, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { TransientTabChatContext } from "./transientTabChat";
import { ComposerBubbleRow } from "./ComposerBubbles";
import { ComposerDock } from "./ComposerDock";
import { useComposerLayout } from "./useComposerLayout";
import { evaluateWhen } from "../../lib/evaluateWhen";
import { ComposerActions } from "./ComposerActions";
import { ComposerStopRefContext } from "./composerToolbar";
import { isDuplicateSend } from "./chatSendGuard";
import { listen } from "../../lib/bridge";
import { useComposerRecall } from "./useComposerRecall";
import { usePersistentDraft } from "../../lib/usePersistentDraft";
import { useChatDeliveryComposer } from "./chatDeliveryComposer";
import { useTouchOptimizedUi } from "../../hooks/useTouchOptimizedUi";
import { classifyComposerDevice, composerEnterIntent, isComposerEnterKey } from "./composerKeyboard";
import { createDelayedMessage, deleteDelayedMessage, listDelayedMessages, listSystemHeartbeats, sendDelayedMessageNow, updateDelayedMessage, type DelayedMessage, type RecurrenceRule } from "./delayedSend";
import { commandSuggestions, filterSlashCommands, type SlashCommandSuggestion } from "../../lib/slashCommands";
import type { PendingPrompt } from "../../lib/types";
import type { QueuedSendItem } from "./composerQueueModel";
import { SlotContent } from "../shared/SlotContent";
import { ComposerContextHeader } from "./ComposerContextHeader";
import { DelayedMessageModal, type DelayedModalTarget } from "./DelayedMessageModal";
import { useMuxSelector } from "../../store/multiplexer/hooks";
import { useMuxStateStore } from "../../store/multiplexer/selectorStore";
import { resolveComposerCommand, runtimeSlashCommands } from "../../lib/runtimeDeclaredControls";
import { runComposerCommand } from "./composerCommand";
import { COMPOSER_MIN_HEIGHT, COMPOSER_MAX_HEIGHT } from "./composerAutosize";
import { ComposerExpandHandle, ExpandedComposer } from "./ExpandedComposer";
import { beginComposition, createCompositionGate, endComposition, isImeKeyEvent } from "./composerComposition";
import { executeRemoteOrderedSend, holdChatSendAdmission, parkRemoteWaitingSend, type ChatSendStatus } from "./chatSendStatus";
import { failChatSendRequest, readChatSends, removeChatSend, setChatSendDraft } from "./chatSendStore";
import { prepareChatDelivery } from "./chatDeliveryPreparation";
import { attachmentHostTarget, composeAttachmentDraft, remoteOptimisticContent } from "./meshAttachmentHandoff";
import { composerAttachmentHandoff } from "./composerAttachmentHandoff";
import { useComposerInsertions } from "./useComposerInsertions";
import { ComposerCapsuleField } from "./ComposerCapsuleField";
import { ComposerTextInput } from "./ComposerTextInput";
import { useComposerMentionTokens } from "./useComposerMentionTokens";
import { useComposerPaste } from "./useComposerPaste";
import { ComposerMentionHighlight } from "./ComposerMentionHighlight";
import { capsuleSpans, capsulesInDraft, hasCapsuleTokens, serializeCapsuleDraft } from "./composerCapsules";
import { replaceTextareaRange, useComposerCapsules, type InlineAttachmentSink } from "./useComposerCapsules";
import { composerSendPlan, resolveComposerSend } from "./composerSendPlan";
import { recordDroppedUploads } from "./DroppedUploadNotice";
import { classifyAttachmentPaths } from "./composerFiles";
import { ComposerMentions, type ComposerMentionsHandle } from "./ComposerMentions";
import { useDsTasksExpander } from "./dsTasks/useDsTasksExpander";
import { ReplyQuote } from "@codeterm/chat-ui";
import { inlineReplyText, replyMarker, type ComposerReply } from "./composerReply";
import { useComposerReply } from "./useComposerReply";
import { useStartupSend } from "./useStartupSend";
import { isTranscriptionFailure, TranscriberSetupAction } from "./voice/TranscriberSetupAction";
import { useDictationDraft, useDictationSelection } from "./voice/dictationDraft";
import { useLiveDictation } from "./voice/useLiveDictation";
import { remoteDictationUnavailable } from "../../lib/transport/dictation";
import { relayTarget } from "../../lib/webApi";
import { ExpandedDictationStatus } from "./voice/DictationStatus";
import { createSpaceDictationHold, SPACE_DICTATION_POP_MS } from "./voice/spaceDictationHold";
import { DICTATION_ACTION, SCREEN_RECORDING_ACTION, SCREENSHOT_ACTION } from "../../lib/mentionSources/actions";
import { requestScreenRecordingToggle, requestScreenshotCapture } from "../../lib/screenshot/screenshotCapability";
import { useComposerActionEvents, useComposerMentionActionOptions } from "./useComposerActionEvents";
import { canonicalMentionSlice, replaceMentionRange } from "./composerMentionTokens";
import type { ComposerMention, MentionQuery } from "../../lib/composerMentions";
import { LIVE_TRANSCRIPT_FILES, useLiveTranscriptHost, type LiveTranscriptFiles } from "./useLiveTranscriptPanel";
import "./liveTranscriptComposer.css";
import { tabActivity } from "../../lib/tabActivity";
import { isPromptSuggestionEnabledForProvider, useCoarsePointer, usePromptSuggestion } from "./usePromptSuggestion";
import { PromptSuggestionOverlay } from "./PromptSuggestionOverlay";
import { useTabSecureInput } from "../SecureInput/SecureInputContext";
import { useComposerAutoFocus } from "./useComposerAutoFocus";
import { useComposerPrewriteRefusal, type DraftExtras } from "./useComposerPrewriteRefusal";
import { OpenQuestionContext, useComposerQuestion } from "./useComposerQuestion";
import { SlashPicker } from "./SlashPicker";
import { useTabUnloadPin } from "../../hooks/terminal/tabUnloadPins";
import { isComposerDraftOverLimit } from "./composerMessageLimit";
import { useComposerMessageLimit } from "./useComposerMessageLimit";
import { recordComposerBeforeInput, recordComposerIgnoredKey, recordComposerPaint, recordComposerRender } from "./composerPerf";
import { t } from "../../i18n";
const VOICE_TRANSCRIBE_ERROR = "Voice transcription failed";

const NO_SUGGESTIONS: SlashCommandSuggestion[] = [];

export function composerHint(hasCommands: boolean, phone: boolean): string {
  if (phone) return hasCommands ? t("Ask anything, @ mention, / actions") : t("Ask anything, @ mention");
  return hasCommands ? t("Ask anything, @ to mention, / for actions") : t("Ask anything, @ to mention");
}

function ChatComposerImpl({
  tabId,
  tabProvider,
  pendingPrompt,
  attachments,
  addAttachments, removeAttachment,
  clearAttachments,
  handlePasteEvent,
  onWillSendMessage,
  addOptimistic,
  updateOptimistic,
  observeChatSendStatus,
  showComposerError,
  accountRecheckKey, onSendAccepted,
  promptDock,
  idlePlaceholder,
  awaitingFirstRunChoice = false,
  replacement,
  inlineAttachmentSink,
  pluginError,
  sessionIntent,
  contextSlot = null,
  isActive = true,
  sendUnavailableReason, remoteWaitState, remoteAuthority, remoteFilesWaitNotice,
  queueItems,
  queueEditable = false,
}: {
  tabId: string;
  tabProvider: string | null;
  /** Whether this composer's tab is the currently active/focused tab.
   *  When false, refocusComposer is a no-op — prevents background tabs
   *  from stealing focus after an async send completes. */
  isActive?: boolean;
  sendUnavailableReason?: string | null; remoteWaitState?: import("./chatDeliveryModel").RemotePeerWaitState | null; remoteAuthority?: import("./remoteSendWaitModel").RemoteWaitAuthority | null; remoteFilesWaitNotice?: string | null;
  pendingPrompt: PendingPrompt | null;
  attachments: string[];
  addAttachments: (paths: string[]) => void;
  removeAttachment: (path: string) => void;
  clearAttachments: () => void;
  handlePasteEvent: (event: ClipboardEvent) => void | Promise<void>;
  onWillSendMessage: (text: string) => void;
  addOptimistic: (content: string) => string;
  updateOptimistic: (id: string, content: string) => void;
  observeChatSendStatus: (status: ChatSendStatus) => void;
  onSendAccepted?: () => void;
  showComposerError: (message: string, access?: import("./prewriteAuthRefusal").AccountAccessIssue) => void;
  accountRecheckKey?: string;
  promptDock?: ReactNode;
  /** What the empty input says instead of "Message", e.g. while the agent waits for a sign-in. */
  idlePlaceholder?: string;
  awaitingFirstRunChoice?: boolean;
  replacement?: ReactNode;
  /** Where pasted and dropped files land as capsules at the caret. */
  inlineAttachmentSink?: MutableRefObject<InlineAttachmentSink | null>;
  pluginError?: string | null;
  sessionIntent?: ChatSessionIntent | null;
  /** Element above the status line that hosts the context header. */
  contextSlot?: HTMLElement | null;
  queueItems?: readonly QueuedSendItem[];
  queueEditable?: boolean;
}) {
  recordComposerRender(tabId);
  const provider = useAgentDescriptor(tabProvider);
  const nativePromptSuggestions = provider?.agent_runtime?.sdkRuntime?.nativePromptSuggestions === true;
  const transcript = useLiveTranscriptHost();
  const { config } = useConfig(Boolean(transcript) || nativePromptSuggestions);
  const liveTranscriptDefaultMicTap = Boolean((config as { live_transcript?: { default_mic_tap?: boolean } } | null)?.live_transcript?.default_mic_tap);
  const transcriptOwner = transcript?.ownerId === tabId;
  const liveLocked = transcriptOwner && transcript?.locked === true;
  const sendPolicy = useStartupSend(tabId);
  const compact = useContext(TransientTabChatContext) !== null;
  // refocusComposer is declared below; this stable forwarder only calls it after a secure card settles.
  const returnFocusFromSecureInput = useLatestCallback(() => refocusComposer(), []);
  const secureInput = useTabSecureInput(tabId, isActive, returnFocusFromSecureInput);
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;

  const [persisted, persist, textDraftStatus] = usePersistentDraft(`tab-session-chat:${tabId}`);
  const [expandedEditor, setExpandedEditor] = useState(false);
  const recall = useComposerRecall(tabId);
  const workspaceId = useMuxSelector(useLatestCallback((state) => state.workspaces.find((workspace) => workspace.tabs.includes(tabId))?.id ?? state.tabs[tabId]?.workspace_id ?? null, [tabId]), Object.is, { tabId });
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerHighlight, setPickerHighlight] = useState(0);
  const touchMode = useTouchOptimizedUi();
  const composerDevice = classifyComposerDevice({
    userAgent: navigator.userAgent, platform: navigator.platform,
    maxTouchPoints: navigator.maxTouchPoints, touchOptimizedUi: touchMode,
  });
  const compositionGate = useRef(createCompositionGate()).current;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const dictationDraft = useDictationDraft(persisted, persist, textareaRef, tabId, compositionGate);
  const { text: input, edit: setInput } = dictationDraft;
  const mentionTokens = useComposerMentionTokens(input, setInput, textareaRef, tabId);
  const displayInput = mentionTokens.draft.text;
  useDictationSelection(dictationDraft, mentionTokens.draft);
  const dictationIdentity = useMuxSelector(useLatestCallback(state => {
    const tab = state.tabs[tabId];
    return JSON.stringify([relayTarget()?.id ?? null, tabId, tab?.pty_id, tab?.agent_session_id, tab?.session_binding_nonce]);
  }, [tabId]), Object.is, { tabId });
  const dictationUnavailable = remoteDictationUnavailable(tabId);
  const dictation = useLiveDictation(tabId, dictationIdentity, isActive && !compact && !replacement && !liveLocked && !dictationUnavailable, {
    prepare(session) {
      const editor = textareaRef.current;
      if (!editor || editor.value !== displayInput) return false;
      const { selectionStart: start, selectionEnd: end } = editor;
      const protectedRanges = [...mentionTokens.draft.tokens, ...capsuleSpans(displayInput)]
        .filter(span => start < span.end && end > span.start);
      const anchor = protectedRanges.length ? Math.max(end, ...protectedRanges.map(span => span.end)) : start;
      dictationDraft.start(session, mentionTokens.draft, anchor, Math.max(anchor, end));
      return true;
    },
    update: update => dictationDraft.update(update, mentionTokens.draft),
    cancel: () => dictationDraft.cancel(mentionTokens.draft),
    composing: () => compositionGate.active,
  });
  const dictationRef = useRef(dictation);
  dictationRef.current = dictation;
  const [spaceArming, setSpaceArming] = useState(false);
  const [spacePop, setSpacePop] = useState(false);
  const spacePopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const spaceHold = useRef<ReturnType<typeof createSpaceDictationHold> | null>(null);
  if (!spaceHold.current) {
    spaceHold.current = createSpaceDictationHold({
      onPhaseChange: (phase) => setSpaceArming(phase === "arming"),
      onStartDictation: () => { void dictationRef.current.start(); },
      onStopDictation: () => { void dictationRef.current.stop(); },
      onInsertSpace: () => {
        const editor = textareaRef.current;
        if (editor && document.activeElement === editor) {
          replaceTextareaRange(editor, editor.selectionStart, editor.selectionEnd, " ");
        }
      },
      onPop: () => {
        if (spacePopTimerRef.current !== null) clearTimeout(spacePopTimerRef.current);
        setSpacePop(true);
        spacePopTimerRef.current = setTimeout(() => {
          spacePopTimerRef.current = null;
          setSpacePop(false);
        }, SPACE_DICTATION_POP_MS);
      },
    });
  }
  useEffect(() => {
    if (dictation.phase === "idle") spaceHold.current?.resetIfDictationEnded();
  }, [dictation.phase]);
  useEffect(() => {
    if (!isActive || replacement || liveLocked) {
      spaceHold.current?.dispose();
      if (spacePopTimerRef.current !== null) { clearTimeout(spacePopTimerRef.current); spacePopTimerRef.current = null; }
      setSpacePop(false);
      return;
    }
    const onKeyUp = (event: KeyboardEvent) => {
      spaceHold.current?.onKeyUp(event.code, document.activeElement === textareaRef.current);
    };
    const onBlur = () => spaceHold.current?.onBlur();
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
      spaceHold.current?.dispose();
      if (spacePopTimerRef.current !== null) { clearTimeout(spacePopTimerRef.current); spacePopTimerRef.current = null; }
    };
  }, [isActive, replacement, liveLocked]);
  const shellRef = useRef<HTMLDivElement>(null);
  const { layout: composerLayout, measure: measureComposer } = useComposerLayout(input, textareaRef, shellRef, compositionGate, !replacement, expandedEditor, isActive);
  const lastSendRef = useRef<{ text: string; at: number }>({ text: "", at: 0 });
  const pendingDraftsRef = useRef(new Set<string>());
  const [delayedMessages, setDelayedMessages] = useState<DelayedMessage[]>([]);
  const [systemHeartbeats, setSystemHeartbeats] = useState<DelayedMessage[]>([]);
  const [delayedBusyId, setDelayedBusyId] = useState<string | null>(null);
  const [delayedModal, setDelayedModal] = useState<DelayedModalTarget | null>(null);
  const [scheduleBusy, setScheduleBusy] = useState(false);
  const [transcriptionFailure, setTranscriptionFailure] = useState<string | null>(null);
  const [composerInvalid, setComposerInvalid] = useState(false);
  const flagComposerError = useLatestCallback((message: string, access?: import("./prewriteAuthRefusal").AccountAccessIssue) => {
    setComposerInvalid(!access || access.kind !== "temporary");
    showComposerError(message, access);
  }, [showComposerError]);
  const muxStore = useMuxStateStore();
  const keepReplyInline = Boolean(tabProvider && provider?.attachments && !provider.attachments.filePaths && provider.attachments.inlineText);
  const capsules = useComposerCapsules({ tabId, textareaRef, sinkRef: inlineAttachmentSink, onError: flagComposerError,
    keepTextInline: Boolean(tabProvider && !provider?.attachments?.filePaths), focusAttachments: !transcriptOwner });
  const paste = useComposerPaste({ draft: input, registryRef: capsules.registryRef, pasteFiles: handlePasteEvent,
    pasteText: [(event, text) => mentionTokens.handlePaste(event, capsules.fromPortable, text), capsules.handlePaste] });
  const addLiveFiles = useLatestCallback((event: Event) => {
    const detail = (event as CustomEvent<LiveTranscriptFiles>).detail;
    if (detail?.ownerId !== tabId || !textareaRef.current) return;
    if ("blob" in detail) {
      detail.upload ??= capsules.uploads.add(detail.blob, detail.name);
    } else if (!detail.accepted) {
      detail.accepted = true;
      capsules.insert(detail.items);
    }
  }, [tabId]);
  useEffect(() => {
    if (!transcriptOwner || replacement) return;
    window.addEventListener(LIVE_TRANSCRIPT_FILES, addLiveFiles);
    return () => window.removeEventListener(LIVE_TRANSCRIPT_FILES, addLiveFiles);
  }, [addLiveFiles, replacement, transcriptOwner]);
  useChatDeliveryComposer(tabId, text => {
    const existing = input;
    setInput(capsules.fromPortable([existing, text].filter(Boolean).join("\n")));
    textareaRef.current?.focus({ preventScroll: true });
  });
  const [composing, setComposing] = useState(false);
  const [filesWaitShown, setFilesWaitShown] = useState(false); useEffect(() => { if (!remoteWaitState) setFilesWaitShown(false); }, [remoteWaitState]);
  const [voiceComposerHidden, setVoiceComposerHidden] = useState(false);
  const [mentionPickerOpen, setMentionPickerOpen] = useState(false);
  const suggestionDescId = useId();
  const coarsePointer = useCoarsePointer() || composerDevice === "phone";
  const agentBusy = useMuxSelector(useLatestCallback((state) => {
    const tab = state.tabs[tabId];
    const status = state.tabStatuses[tabId];
    const activity = tabActivity(tab, status);
    return activity.active
      || activity.kind === "waiting-on-user"
      || status === "Working"
      || status === "Waiting"
      || tab?.agent_state?.state === "working"
      || tab?.agent_runtime_state?.active_turn_started_at_ms != null
      || Boolean(tab?.agent_runtime_questions?.length);
  }, [tabId]), Object.is, { tabId });
  const capsulesActive = !composing && hasCapsuleTokens(input);
  useTabUnloadPin(tabId, "upload", capsules.uploads.uploads.some((upload) => upload.state === "uploading"));
  useTabUnloadPin(tabId, "dictation", dictation.phase !== "idle" || voiceComposerHidden);
  useTabUnloadPin(tabId, "dialog", delayedModal !== null || expandedEditor || Boolean(secureInput.dock));
  const attachInline = async (paths: string[]) => {
    promptSuggestion.consumeOnInput();
    return capsules.insert(await classifyAttachmentPaths(paths));
  };
  const commands = useMuxSelector(useLatestCallback(state => {
    const tab = state.tabs[tabId];
    const base = tab?.agent_runtime_state?.controls?.commands !== undefined
      ? commandSuggestions(tab.agent_runtime_state.controls.commands ?? [])
      : cachedSlashCommands(tab?.provider_signals?.capabilities ?? (tab?.backing?.kind === "chat_backend" ? {status:"unavailable",reason:"Commands not declared"} : undefined));
    return runtimeSlashCommands(tab, provider, base);
  }, [tabId, provider]), slashCommandsEqual, { tabId });
  const firstLine = input.split("\n")[0] || "";
  const suggestions = useMemo(
    () => filterSlashCommands(firstLine, commands),
    [firstLine, commands],
  );

  const refocusComposer = useLatestCallback(() => {
    if (!isActiveRef.current) return;
    const focus = () => {
      if (!isActiveRef.current) return;
      textareaRef.current?.focus({ preventScroll: true });
    };
    if (!textareaRef.current) return;
    focus();
    requestAnimationFrame(() => {
      if (document.activeElement !== textareaRef.current) focus();
    });
  }, []);
  const closeExpandedEditor = () => {
    const expanded = textareaRef.current;
    const selection = expanded && {
      start: expanded.selectionStart,
      end: expanded.selectionEnd,
      direction: expanded.selectionDirection,
      value: expanded.value,
    };
    // Keep focus restoration in the dismiss gesture on mobile.
    flushSync(() => setExpandedEditor(false));
    const compactEditor = textareaRef.current;
    if (!isActiveRef.current || !compactEditor || compactEditor === expanded) return;
    compactEditor.focus({ preventScroll: true });
    if (selection && compactEditor.value === selection.value) {
      compactEditor.setSelectionRange(selection.start, selection.end, selection.direction ?? "none");
    }
  };
  const returnedVoiceRef = useRef<string[]>([]);
  const restoreText = useLatestCallback((portable: string) => {
    const restored = capsules.fromPortable(portable);
    setInput(restored);
    if (textareaRef.current && textareaRef.current.value.length === 0) textareaRef.current.value = restored === input ? displayInput : restored;
    lastSendRef.current = { text: "", at: 0 };
    refocusComposer();
    return restored;
  }, []);
  const restoreRefusedDraft = useLatestCallback((portable: string, extras: DraftExtras) => {
    returnedVoiceRef.current = extras.voice; addAttachments(extras.attachments); if (extras.reply) reply.set(extras.reply);
    return restoreText(portable);
  }, []);
  const heldComposerExtras = useLatestCallback(() => ({ attachments, reply: reply.replyRef.current }), []);
  const prewriteRefusal = useComposerPrewriteRefusal({ tabId, input, restoreDraft: restoreRefusedDraft, accountRecheckKey, onRefusal: flagComposerError, held: heldComposerExtras });
  const openQuestion = useComposerQuestion({ input, commands, textareaRef, restore: restoreText, prepend: setInput, holdsMore: () => attachments.length > 0 || reply.replyRef.current !== null, remember: recall.remember, resend: (text) => void send([], text) });
  useComposerInsertions(tabId, capsules.insertContext);
  const reply = useComposerReply(tabId, flagComposerError, refocusComposer, keepReplyInline);
  const messageLimit = useComposerMessageLimit({
    tabId, tabProvider, provider, input, displayInput, capsules: capsules.registry,
    attachments, reply: reply.reply, keepReplyInline, textareaRef,
    attachTextAsFile: capsules.attachTextAsFile, refocusComposer,
  });
  const hasDraftContent = input.length > 0
    || attachments.length > 0
    || hasCapsuleTokens(input)
    || capsules.uploads.uploads.length > 0
    || reply.reply !== null;
  useTabUnloadPin(tabId, "draft", hasDraftContent);
  const stopRef = useContext(ComposerStopRefContext);
  const promptSuggestion = usePromptSuggestion(tabId, {
    draftEmpty: input.length === 0,
    hasAttachments: attachments.length > 0,
    hasCapsules: hasCapsuleTokens(input) || capsules.uploads.uploads.length > 0,
    hasReply: reply.reply !== null,
    awaitingFirstRunChoice,
    agentBusy,
    hasPendingPrompt: Boolean(pendingPrompt || promptDock || secureInput.composerPlaceholder),
    hasPluginError: Boolean(pluginError || composerInvalid),
    pickerOpen,
    mentionPickerOpen,
    composing: composing || compositionGate.active,
    voiceActive: dictation.phase !== "idle" || voiceComposerHidden || liveLocked,
    isActive,
  }, isPromptSuggestionEnabledForProvider(tabProvider, provider, config), `${tabProvider ?? ""}:${dictationIdentity}`, nativePromptSuggestions);
  const prevDraftContentRef = useRef({ tabId, hasDraftContent });
  useEffect(() => {
    const prev = prevDraftContentRef.current;
    prevDraftContentRef.current = { tabId, hasDraftContent };
    if (prev.tabId === tabId && !prev.hasDraftContent && hasDraftContent) {
      promptSuggestion.consumeOnInput();
    }
  }, [tabId, hasDraftContent, promptSuggestion.consumeOnInput]);
  const pendingSuggestionCaretRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    const caret = pendingSuggestionCaretRef.current;
    if (caret === null) return;
    pendingSuggestionCaretRef.current = null;
    const editor = textareaRef.current;
    if (editor) {
      editor.focus({ preventScroll: true });
      editor.setSelectionRange(caret, caret);
    }
  }, [displayInput]);
  const acceptPromptSuggestion = useLatestCallback(() => {
    const text = promptSuggestion.accept();
    if (!text) return;
    pendingSuggestionCaretRef.current = text.length;
    setComposerInvalid(false);
    recall.reset();
    setInput(text);
    textareaRef.current?.focus({ preventScroll: true });
  }, []);
  const mentionPicker = useRef<ComposerMentionsHandle>(null);
  const mentionActionOptions = useComposerMentionActionOptions(config.keybindings);
  function pickMention(mention: ComposerMention, query: MentionQuery) {
    if (mention.id === SCREENSHOT_ACTION || mention.id === SCREEN_RECORDING_ACTION) {
      const editor = textareaRef.current;
      if (editor && editor.value === displayInput) replaceTextareaRange(editor, query.start, query.end, "", false);
      if (mention.id === SCREENSHOT_ACTION) requestScreenshotCapture({ tabId, source: "mention" });
      else requestScreenRecordingToggle({ tabId });
      return;
    }
    if (mention.id !== DICTATION_ACTION) { mentionTokens.insert(mention, query); return; }
    if (dictationUnavailable) { flagComposerError(dictationUnavailable); return; }
    const editor = textareaRef.current;
    if (!editor || editor.value !== displayInput || dictation.active()) return;
    const draft = mentionTokens.draft;
    const anchor = canonicalMentionSlice(draft, 0, query.start).length;
    const canonical = replaceMentionRange(draft, query.start, query.end, "");
    replaceTextareaRange(editor, query.start, query.end, "", false);
    void dictation.start(session => {
      dictationDraft.startAt(session, canonical, anchor, anchor);
      return true;
    });
  }
  const attachScreenshotBlob = useLatestCallback((blob: Blob, filename: string) => {
    promptSuggestion.consumeOnInput();
    void capsules.uploads.add(blob, filename);
  }, [capsules.uploads, promptSuggestion.consumeOnInput]);
  const attachScreenshotPath = useLatestCallback((path: string) => {
    promptSuggestion.consumeOnInput();
    capsules.insert([{ path, kind: attachmentKindForPath(path) }]);
  }, []);
  useComposerActionEvents({
    tabId, isActive, replacement: Boolean(replacement), liveLocked,
    dictationActive: () => dictationRef.current.active(),
    startDictation: () => dictationRef.current.start(),
    stopDictation: () => dictationRef.current.stop(),
    dictationUnavailable, flagError: flagComposerError,
    onAttachBlob: attachScreenshotBlob, onAttachPath: attachScreenshotPath, onRefocus: refocusComposer,
  });
  const { expand: expandDsTasks, plansSink } = useDsTasksExpander(tabId);

  useLayoutEffect(() => { recordComposerPaint(); }, [input]);

  useEffect(() => {
    setPickerOpen(suggestions.length > 0);
    setPickerHighlight(0);
  }, [firstLine, suggestions.length]);

  useComposerAutoFocus({
    tabId, isActive, textareaRef, isPhoneDevice: composerDevice === "phone", muxStore,
  });

  const delayedFeedRef = useRef<ReturnType<typeof createDelayedMessageFeed> | null>(null);
  const delayedTabRef = useRef<string | null>(null);
  const refreshDelayedMessages = useLatestCallback(async () => {
    await delayedFeedRef.current?.refresh();
  }, []);

  useEffect(() => {
    if (!isActive) return;
    if (delayedTabRef.current !== tabId) {
      setDelayedMessages([]);
      setSystemHeartbeats([]);
    }
    delayedTabRef.current = tabId;
    const feed = createDelayedMessageFeed(tabId, {
      load: listDelayedMessages,
      publish: (messages) => {
        setDelayedMessages(keepHeldEmpty(messages));
        setDelayedModal((target) => target?.kind === "edit"
          ? (messages.some((message) => message.id === target.message.id && canSendDelayedMessage(message)) ? target : null)
          : target);
      },
      subscribe: (changed) => listen<{ tabId?: string }>("delayed-send-changed", (event) => {
        changed(event.payload?.tabId);
      }),
    });
    const heartbeatFeed = createDelayedMessageFeed(tabId, {
      load: listSystemHeartbeats,
      publish: (messages) => setSystemHeartbeats(keepHeldEmpty(messages)),
      subscribe: changed => listen<{ tabId?: string }>("delayed-send-changed", event => changed(event.payload?.tabId)),
    });
    const refresh = () => { void feed.wake(); void heartbeatFeed.wake(); };
    const wake = () => {
      if (document.visibilityState !== "hidden") refresh();
    };
    const stopResync = onResync(refresh);
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("focus", wake);
    window.addEventListener(TERMINAL_VIEWER_RECONNECTED_EVENT, wake);
    delayedFeedRef.current = feed;
    return () => {
      stopResync();
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("focus", wake);
      window.removeEventListener(TERMINAL_VIEWER_RECONNECTED_EVENT, wake);
      feed.dispose();
      heartbeatFeed.dispose();
      if (delayedFeedRef.current === feed) delayedFeedRef.current = null;
    };
  }, [tabId, isActive]);

  function pickSuggestion(cmd: SlashCommandSuggestion) {
    const lines = input.split("\n");
    lines[0] = cmd.name + " ";
    setInput(lines.join("\n"));
    setPickerOpen(false);
    refocusComposer();
  }

  function buildDraft(extraAttachments: string[] = [], canonical = input) {
    const text = canonical.trim();
    const cleanExtraAttachments = [...extraAttachments, ...attachments.filter(path => returnedVoiceRef.current.includes(path))]
      .map((p) => p.trim())
      .filter((p, i, all) => p.length > 0 && all.indexOf(p) === i);
    const allAttachments = [...attachments];
    for (const p of cleanExtraAttachments) {
      if (!allAttachments.includes(p)) allAttachments.push(p);
    }
    const quoted = reply.replyRef.current;
    if (!text && allAttachments.length === 0 && !quoted) return;
    return { text, allAttachments, recordedVoiceAttachments: cleanExtraAttachments, quoted };
  }

  async function composeDraft(
    text: string,
    allAttachments: string[],
    recordedVoiceAttachments: string[],
    quoted: ComposerReply | null,
  ) {
    return composeAttachmentDraft(
      tabId,
      text,
      allAttachments,
      recordedVoiceAttachments,
      composerAttachmentHandoff,
      capsules.registryRef.current,
      quoted,
      keepReplyInline,
    );
  }

  async function send(extraAttachments: string[] = [], canonical?: string) {
    if (!sendPolicy.allowed) return;
    const draft = buildDraft(extraAttachments, canonical);
    if (sendUnavailableReason) { if (draft) flagComposerError(sendUnavailableReason); return; }
    if (!draft) { openQuestion.submit(); return; }
    const { text, allAttachments, recordedVoiceAttachments, quoted } = draft;
    const hasMedia = allAttachments.length > 0 || recordedVoiceAttachments.length > 0 || capsulesInDraft(text, capsules.registryRef.current).length > 0 || capsules.uploads.uploads.length > 0;
    if (remoteWaitState && hasMedia) { setFilesWaitShown(true); return; }
    const command = resolveComposerCommand(muxStore.getState().tabs[tabId], provider, {
      text,
      hasAttachments: allAttachments.length > 0 || recordedVoiceAttachments.length > 0,
      hasReply: quoted !== null,
    });
    const routed = openQuestion.take(text, allAttachments.length + recordedVoiceAttachments.length, quoted !== null, command.kind !== "none");
    if (routed === "taken") { setExpandedEditor(false); setInput(""); if (textareaRef.current) textareaRef.current.value = ""; refocusComposer(); }
    if (routed !== "message") return;
    if (command.kind === "none" && isComposerDraftOverLimit(
      { text, capsules: capsules.registryRef.current, attachments: allAttachments, reply: quoted, keepReplyInline },
      messageLimit.maxBytes,
    )) {
      messageLimit.revealNotice();
      return;
    }
    const target = { expectedRecipient: sendPolicy.recipient };
    const attachmentError = composerAttachmentError(provider?.attachments, text, allAttachments,
      recordedVoiceAttachments, capsules.registryRef.current, quoted, provider?.transport === "chat_backend");
    if (tabProvider && attachmentError) { flagComposerError(authoredCause(attachmentError, attachmentError)); return; }
    if (command.kind === "refused") { flagComposerError(command.code ? JSON.stringify({ ok: false, error: { code: command.code, message: command.reason } }) : authoredCause(command.reason)); return; }
    if (command.kind === "run") {
      await runComposerCommand({ tabId, text, running: pendingDraftsRef.current, textareaRef, run: command.run,
        accepted: () => recall.remember(capsules.toPortable(text)), fail: flagComposerError, refocus: refocusComposer,
        clear: () => {
          setExpandedEditor(false); setInput(""); if (textareaRef.current) textareaRef.current.value = "";
          clearAttachments(); capsules.detach(); reply.clearIfSent(quoted); setComposerInvalid(false);
        } });
      return;
    }
    const registry = capsules.registryRef.current;
    const dupKey = JSON.stringify([text, allAttachments, recordedVoiceAttachments,
      capsulesInDraft(text, registry).map(({ kind, path, uploadId }) => [kind, path, uploadId]), quoted]);
    const duplicate = pendingDraftsRef.current.has(dupKey)
      || isDuplicateSend(lastSendRef.current, dupKey, Date.now());
    const portable = capsules.toPortable(text);
    setExpandedEditor(false);
    setInput("");
    if (textareaRef.current) textareaRef.current.value = "";
    clearAttachments();
    const plan = composerSendPlan(text, registry, capsules.uploads.uploads);
    const capturedUploads = duplicate ? [] : capsules.uploads.take(plan.uploadIds);
    capsules.detach();
    reply.clearIfSent(quoted);
    if (duplicate) return;
    lastSendRef.current = { text: dupKey, at: Date.now() };
    pendingDraftsRef.current.add(dupKey);
    secureInput.notePlainChatSubmitted();
    onWillSendMessage(text);
    const voicePendingContent = recordedVoiceAttachments.map(path => formatAttachmentMarker(path, "voice", "voice")).join("\n");
    const replyPreview = quoted
      ? (keepReplyInline || !quoted.path ? inlineReplyText(quoted) : replyMarker(quoted))
      : "";
    const isRemoteTarget = attachmentHostTarget(tabId, composerAttachmentHandoff.relayPeerId()).kind !== "local";
    const initialOptimistic = recordedVoiceAttachments.length > 0
      ? voicePendingContent
      : isRemoteTarget
        ? remoteOptimisticContent(text, registry, allAttachments, quoted, keepReplyInline)
        : portable || allAttachments.join(" ") || replyPreview;
    const optimisticId = addOptimistic(initialOptimistic);
    prewriteRefusal.trackSend(optimisticId, portable, { attachments: allAttachments, voice: recordedVoiceAttachments, reply: quoted });
    const releaseAdmission = holdChatSendAdmission(tabId, optimisticId);
    const deliveryDraft = { text, attachments: allAttachments, recordedVoiceAttachments,
      ...(recordedVoiceAttachments.length ? { voiceTranscribing: true } : {}),
      capsules: registry, reply: quoted, ...(keepReplyInline ? { inlineReply: true } : {}) };
    setChatSendDraft(tabId, optimisticId, deliveryDraft, target);
    setComposerInvalid(false);
    refocusComposer();
    let composed: string;
    try {
      const send = readChatSends(tabId).find((item) => item.id === optimisticId)
        ?? { id: optimisticId, correlationId: optimisticId, content: portable, sentAtMs: Date.now(), draft: deliveryDraft };
      const results = await Promise.all(capturedUploads.map(async item => ({ ...item, path: await item.result })));
      const resolved = resolveComposerSend(text, registry, new Map(results.map(item => [item.upload.id, item.path])));
      recordDroppedUploads(tabId, optimisticId, results.filter(item => !item.path).map(item => item.upload));
      if (!resolved.text.trim() && !allAttachments.length && !quoted) {
        const dropped = readChatSends(tabId).find(item => item.id === optimisticId)?.droppedUploads;
        throw new Error(dropped?.length ? `No message was sent because its attachments failed: ${dropped.join(", ")}`
          : "No message was sent because the prepared message is empty.");
      }
      const readyDraft = { ...deliveryDraft, ...resolved, voiceTranscribing: false };
      setChatSendDraft(tabId, optimisticId, readyDraft);
      prewriteRefusal.trackReady(optimisticId, serializeCapsuleDraft(resolved.text, resolved.capsules));
      if (remoteWaitState) { updateOptimistic(optimisticId, remoteOptimisticContent(resolved.text, resolved.capsules, allAttachments, quoted, keepReplyInline)); parkRemoteWaitingSend(tabId, optimisticId, remoteWaitState, remoteAuthority); recall.remember(portable); releaseAdmission(); pendingDraftsRef.current.delete(dupKey); refocusComposer(); return; }
      composed = await prepareChatDelivery(tabId, { ...send, draft: readyDraft }, expandDsTasks);
      if (!composed.trim()) {
        releaseAdmission();
        failChatSendRequest(tabId, optimisticId, "No message was sent because the prepared message is empty.");
        pendingDraftsRef.current.delete(dupKey);
        return;
      }
      if (messageLimit.exceedsLimit(composed)) {
        releaseAdmission();
        removeChatSend(tabId, optimisticId);
        pendingDraftsRef.current.delete(dupKey);
        if (lastSendRef.current.text === dupKey) lastSendRef.current = { text: "", at: 0 };
        restoreRefusedDraft(portable, { attachments: allAttachments, voice: recordedVoiceAttachments, reply: quoted });
        messageLimit.revealNotice();
        return;
      }
      updateOptimistic(optimisticId, composed);
    } catch (error) {
      releaseAdmission();
      if (recordedVoiceAttachments.length) setChatSendDraft(tabId, optimisticId, { ...deliveryDraft, voiceTranscribing: false });
      failChatSendRequest(tabId, optimisticId, error);
      pendingDraftsRef.current.delete(dupKey);
      return;
    }
    try {
      const outcome = await executeRemoteOrderedSend({ tabId, sendId: optimisticId, content: composed, target, remoteAuthority, hasMedia });
      if (outcome.kind === "parked") { recall.remember(portable); return; }
      if (outcome.kind === "blocked_media") { removeChatSend(tabId, optimisticId); if (lastSendRef.current.text === dupKey) lastSendRef.current = { text: "", at: 0 }; restoreRefusedDraft(portable, { attachments: allAttachments, voice: recordedVoiceAttachments, reply: quoted }); setFilesWaitShown(true); return; }
      const status = outcome.status;
      if (status.send_id) prewriteRefusal.bindSendId(optimisticId, status.send_id);
      observeChatSendStatus(status);
      if (status.state !== "failed") { onSendAccepted?.(); openQuestion.passedBy(); }
      recall.remember(portable);
    } catch (e) {
      if (!prewriteRefusal.handleRequestError(optimisticId, e)) {
        console.warn("[chat-send] optimistic delivery failed", { tabId, messageId: optimisticId, error: e instanceof Error ? e.message : String(e) });
      }
    } finally {
      releaseAdmission();
      pendingDraftsRef.current.delete(dupKey);
      refocusComposer();
    }
  }

  async function scheduleDraft(text: string, scheduledAtMs: number | null, recurrence?: RecurrenceRule) {
    const draft = buildDraft() ?? { allAttachments: [], recordedVoiceAttachments: [], quoted: null };
    const body = text.trim();
    if (!body && draft.allAttachments.length === 0 && !draft.quoted) return;
    const attachmentError = composerAttachmentError(provider?.attachments, body, draft.allAttachments,
      draft.recordedVoiceAttachments, capsules.registryRef.current, draft.quoted, provider?.transport === "chat_backend");
    if (tabProvider && attachmentError) { flagComposerError(authoredCause(attachmentError, attachmentError)); return; }
    setScheduleBusy(true);
    setTranscriptionFailure(null);
    try {
      const pendingDraft = composeDraft(
        body,
        draft.allAttachments,
        draft.recordedVoiceAttachments,
        draft.quoted,
      );
      const { composed, transcribeFailed } = await pendingDraft;
      if (transcribeFailed) {
        setDelayedModal(null);
        setTranscriptionFailure(VOICE_TRANSCRIBE_ERROR);
        return;
      }
      if (messageLimit.exceedsLimit(composed)) {
        setDelayedModal(null);
        messageLimit.revealNotice();
        return;
      }

      await createDelayedMessage(tabId, composed, scheduledAtMs, recurrence);
      setInput("");
      clearAttachments();
      capsules.clear();
      reply.clearIfSent(draft.quoted);
      setDelayedModal(null);
      await refreshDelayedMessages();
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      if (isTranscriptionFailure(reason)) {
        setDelayedModal(null);
        setTranscriptionFailure(reason);
      }
      else flagComposerError(reason);
    } finally {
      setScheduleBusy(false);
      refocusComposer();
    }
  }

  async function withDelayedBusy(id: string, op: () => Promise<void>) {
    setDelayedBusyId(id);
    try {
      await op();
      await refreshDelayedMessages();
    } catch (e) {
      showComposerError(e instanceof Error ? e.message : String(e));
      await refreshDelayedMessages();
    } finally {
      setDelayedBusyId(null);
      refocusComposer();
    }
  }

  function closeDelayedModal() {
    setDelayedModal(null);
    refocusComposer();
  }

  function runOnDelayed(id: string, op: () => Promise<unknown>) {
    setDelayedModal(null);
    void withDelayedBusy(id, async () => {
      await op();
    });
  }

  // Stable identities so the memoized header and pickers sit out keystrokes.
  const openScheduleModal = useLatestCallback(() => setDelayedModal({ kind: "create", text: input.trim() }), []);
  const editDelayed = useLatestCallback((message: DelayedMessage) => setDelayedModal({ kind: "edit", message }), []);
  const deleteDelayed = useLatestCallback((id: string) => void withDelayedBusy(id, async () => {
    await deleteDelayedMessage(id);
  }), []);
  const pickSlashCommand = useLatestCallback(pickSuggestion, []);
  const sendFinalized = useLatestCallback(() => {
    if (isActiveRef.current) void send([], dictationDraft.current());
  }, []);
  function sendFromComposer() {
    if (!sendPolicy.allowed) return;
    if (sendUnavailableReason) {
      if (hasDraftContent) flagComposerError(sendUnavailableReason);
      return;
    }
    if (dictation.active()) dictation.finishThen(sendFinalized);
    else void send([], dictationDraft.current());
  }

  const openLiveTranscript = useLatestCallback(() => {
    if (!transcript || liveLocked) return;
    const anchorRect = shellRef.current?.getBoundingClientRect() ?? null;
    if (dictation.active()) {
      void Promise.resolve(dictation.cancel()).finally(() => {
        transcript.open(tabId, { autostart: true, anchorRect });
      });
      return;
    }
    transcript.open(tabId, { autostart: true, anchorRect });
  }, [liveLocked, tabId, transcript]);

  if (replacement) return <ComposerDock mode={composerLayout.mode} ref={shellRef}>{replacement}</ComposerDock>;

  const draftSaveHint = (textDraftStatus.saveUnavailable || capsules.draftSaveUnavailable || reply.draftSaveUnavailable)
    && (input.length > 0 || reply.reply !== null);

  const composerActions = (
    <ComposerActions
      compact={compact}
      canAttach={!compact}
      expanded={expandedEditor}
      tabId={tabId}
      onAttach={(paths) => void attachInline(paths)}
      uploadFiles={(files) => {
        promptSuggestion.consumeOnInput();
        return capsules.uploads.addFiles(files);
      }}
      onComposerHiddenChange={setVoiceComposerHidden}
      onSend={sendFromComposer}
      onSchedule={!liveLocked && dictation.phase === "idle" ? () => { setExpandedEditor(false); openScheduleModal(); } : undefined}
      onSendWithAttachments={(paths) => void send(paths)}
      onError={flagComposerError}
      sendDisabled={liveLocked || !sendPolicy.allowed || (!input.trim() && attachments.length === 0 && !reply.reply)}
      sendUnavailableReason={sendUnavailableReason}
      dictation={liveLocked ? undefined : dictation}
      onOpenLiveTranscript={transcript && !liveLocked ? openLiveTranscript : undefined}
      liveTranscriptOnTap={liveTranscriptDefaultMicTap && !liveLocked && Boolean(transcript?.canOpen(tabId))}
      hideActionButton={liveLocked}
      inputOverlay={liveLocked && transcript ? (
        <div className="ct-live-lock" data-testid="live-transcript-composer-lock">
          <span className="ct-live-lock-label">
            <span className="ct-live-dot" data-live="true" aria-hidden="true" />
            <span className="ct-live-lock-title">Live Transcript is listening</span>
            <span className="ct-live-lock-hint hidden sm:inline">Drop or paste files here</span>
          </span>
          <button
            type="button"
            className="ct-live-lock-open"
            onClick={() => transcript.open(tabId, { anchorRect: shellRef.current?.getBoundingClientRect() ?? null })}
          >
            <AudioLines size={13} aria-hidden="true" />Open Transcript
          </button>
        </div>
      ) : undefined}
      spaceArming={spaceArming}
      spacePop={spacePop}
      hasText={liveLocked || input.trim().length > 0 || attachments.length > 0 || reply.reply !== null}
      cardNotice={!liveLocked ? messageLimit.notice : undefined}
      cardHeader={(reply.reply || attachments.length > 0) && <>
        {reply.reply && <ReplyQuote label={reply.reply.label} excerpt={reply.reply.excerpt} onRemove={() => { reply.clear(); refocusComposer(); }} />}
        {attachments.length > 0 && <ComposerBubbleRow attachments={attachments} onRemove={removeAttachment} />}
      </>}
      cardFooter={(draftSaveHint || paste.notice || (remoteFilesWaitNotice && (attachments.length > 0 || hasCapsuleTokens(input) || capsules.uploads.uploads.length > 0 || filesWaitShown))) ? <>
        {remoteFilesWaitNotice && (attachments.length > 0 || hasCapsuleTokens(input) || capsules.uploads.uploads.length > 0 || filesWaitShown) && <span role="status" className="text-[11px] text-[var(--ct-muted-fg)]">{remoteFilesWaitNotice}</span>}
        {paste.notice && <span role="status" className="text-[11px] text-[var(--ct-muted-fg)]">{paste.notice}</span>}
        {draftSaveHint && <span role="note" data-testid="draft-save-hint" className="text-[11px] text-[var(--ct-muted-fg)]">
          Draft kept in memory — local save unavailable
        </span>}
      </> : undefined}
    >
      {transcriptionFailure && <TranscriberSetupAction reason={transcriptionFailure} />}
      <SlashPicker
        suggestions={!liveLocked && pickerOpen ? suggestions : NO_SUGGESTIONS}
        highlighted={pickerHighlight}
        triggerRef={textareaRef}
        onHighlight={setPickerHighlight}
        onPick={pickSlashCommand}
      />
      {!liveLocked && <ComposerMentions ref={mentionPicker} tabId={tabId} input={displayInput} setInput={mentionTokens.change} onInsert={pickMention} tokens={mentionTokens.draft.tokens}
        actionOptions={mentionActionOptions} onPicked={refocusComposer} onActiveChange={setMentionPickerOpen} textareaRef={textareaRef} anchorRef={shellRef} />}
      {plansSink}
      {!sendPolicy.allowed && <span role="status">Connecting to chat — sending is unavailable</span>}
      <ComposerCapsuleField
        tabId={tabId}
        value={displayInput}
        registry={capsules.registry}
        active={capsulesActive}
        tabActive={isActive}
        textareaRef={textareaRef}
        marginPx={composerLayout.editorPx > COMPOSER_MIN_HEIGHT ? 8 : 0}
        onRemove={capsules.remove}
        onReplacePath={capsules.replacePath}
        uploads={capsules.uploads.uploads}
        onRetry={(id) => { void capsules.uploads.retry(id); }}
        isComposing={() => compositionGate.active}
      >
        <span role="status" aria-live="polite" className="sr-only">{mentionTokens.announcement}</span>
        <ComposerTextInput
          data-testid="chat-composer"
          data-tab-id={tabId}
          data-dictating={dictation.phase === "listening" ? "true" : undefined}
          aria-label={t("Message composer")}
          aria-describedby={promptSuggestion.offered ? suggestionDescId : undefined}
          readOnly={liveLocked}
          aria-invalid={composerInvalid}
          ref={textareaRef}
          value={displayInput}
          onChange={(e) => {
            if (e.target.value.length > 0) promptSuggestion.consumeOnInput();
            setComposerInvalid(false);
            recall.reset();
            mentionTokens.change(e.target.value, (e.nativeEvent as InputEvent).inputType);
            mentionPicker.current?.syncSelection(e.currentTarget);
          }}
          onBeforeInput={(e) => {
            recordComposerBeforeInput(e.nativeEvent.inputType || "beforeinput");
            mentionTokens.beforeInput(e);
            if (!e.defaultPrevented) dictationDraft.noteSelection(mentionTokens.draft, e.nativeEvent.inputType || "");
          }}
          onKeyDown={(e) => {
            if (liveLocked) return;
            recordComposerIgnoredKey(e.key);
            if (isImeKeyEvent(compositionGate, e.nativeEvent.isComposing, e.nativeEvent.keyCode)) return;
            if (e.code === "Escape" && dictation.active()) {
              e.preventDefault();
              e.stopPropagation();
              dictation.cancel();
              return;
            }
            if (!dictationUnavailable && spaceHold.current?.onKeyDown({
              code: e.code,
              repeat: e.repeat,
              shiftKey: e.shiftKey,
              ctrlKey: e.ctrlKey,
              metaKey: e.metaKey,
              altKey: e.altKey,
              isComposing: e.nativeEvent.isComposing,
            }, {
              empty: input.length === 0 && attachments.length === 0 && !reply.reply,
              dictating: dictation.active(),
              pickerOpen,
              composing: compositionGate.active,
            })) {
              e.preventDefault();
              return;
            }
            let enterIntent = composerEnterIntent(composerDevice, {
              code: e.code, key: e.key, keyCode: e.nativeEvent.keyCode, shiftKey: e.shiftKey, ctrlKey: e.ctrlKey,
              metaKey: e.metaKey, altKey: e.altKey, isComposing: e.nativeEvent.isComposing,
            });
            if (mentionPicker.current?.handleKey(e)) return;
            if (mentionTokens.handleKey(e)) { mentionPicker.current?.syncSelection(e.currentTarget); return; }
            if (expandedEditor && isComposerEnterKey(e)) {
              enterIntent = (e.ctrlKey || e.metaKey) ? "submit" : "newline";
            }
            if (isComposerEnterKey(e)) {
              if (enterIntent !== "submit") {
                if (enterIntent === "newline") setPickerOpen(false);
                return;
              }
            }
            if (capsules.handleKeyDown(e)) return;
            const shortcutContext = { composerFocus: isActive, composing: compositionGate.active,
              pickerOpen, atStart: e.currentTarget.selectionStart === 0 };
            if ((e.code === "ArrowUp" || e.code === "ArrowDown") && evaluateWhen("composerFocus && !composing && !pickerOpen && atStart", shortcutContext)) {
              const previous = recall.move(capsules.toPortable(input), e.code === "ArrowUp" ? -1 : 1);
              if (previous !== undefined) { e.preventDefault(); setInput(capsules.fromPortable(previous)); }
              return;
            }
            if (e.code === "KeyS" && (e.ctrlKey || e.metaKey) && e.shiftKey && evaluateWhen("composerFocus && !composing && !pickerOpen", shortcutContext)) {
              e.preventDefault();
              setInput(capsules.fromPortable(recall.stash(capsules.toPortable(input))));
              return;
            }
            if (pickerOpen) {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setPickerHighlight((h) => Math.min(h + 1, suggestions.length - 1));
                return;
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setPickerHighlight((h) => Math.max(h - 1, 0));
                return;
              }
              if (e.key === "Tab" || enterIntent === "submit") {
                e.preventDefault();
                const cmd = suggestions[pickerHighlight];
                if (cmd) pickSuggestion(cmd);
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                setPickerOpen(false);
                return;
              }
            }
            if (e.key === "Escape" && !input && reply.reply) {
              e.preventDefault();
              e.stopPropagation();
              reply.clear();
              return;
            }
            if (
              e.key === "Tab"
              && !e.shiftKey
              && !e.ctrlKey
              && !e.metaKey
              && !e.altKey
              && document.activeElement === e.currentTarget
              && promptSuggestion.offered
            ) {
              e.preventDefault();
              acceptPromptSuggestion();
              return;
            }
            if (e.key === "Escape" && promptSuggestion.offered) {
              e.preventDefault();
              e.stopPropagation();
              e.nativeEvent.stopPropagation();
              promptSuggestion.dismiss();
              return;
            }
            // Esc with nothing else to close presses Stop, as in a terminal agent; the draft is kept.
            if (e.key === "Escape" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && stopRef.current) {
              e.preventDefault();
              e.stopPropagation();
              stopRef.current();
              return;
            }
            if (enterIntent === "submit") {
              e.preventDefault();
              sendFromComposer();
            }
          }}
          onCompositionStart={() => {
            if (textareaRef.current) mentionTokens.snapSelection(textareaRef.current);
            dictationDraft.noteSelection(mentionTokens.draft, "insertCompositionText");
            beginComposition(compositionGate);
            if (capsulesActive || promptSuggestion.offered) setComposing(true);
            if (typeof window !== "undefined") window.__composerPerf?.compositionEvents.push("start");
          }}
          onCompositionEnd={(e) => {
            endComposition(compositionGate);
            setComposing(false);
            // Commit the finished draft once and run the autosize the gate
            // deferred; both are no-ops when state already mirrors the DOM.
            mentionTokens.change(e.currentTarget.value);
            dictation.compositionEnded();
            measureComposer();
            if (typeof window !== "undefined") window.__composerPerf?.compositionEvents.push("end");
          }}
          onPaste={(e) => {
            promptSuggestion.consumeOnInput();
            if (liveLocked) {
              e.preventDefault();
              void handlePasteEvent(e.nativeEvent);
              return;
            }
            paste.handlePaste(e);
          }}
          onCopy={(e) => { capsules.snapSelection(e.currentTarget); if (!mentionTokens.handleCopy(e, false, capsules.toPortable)) capsules.handleCopy(e, false); }}
          onCut={(e) => { if (liveLocked) { e.preventDefault(); return; } capsules.snapSelection(e.currentTarget); if (!mentionTokens.handleCopy(e, true, capsules.toPortable)) capsules.handleCopy(e, true); }}
          onSelect={(e) => { capsules.snapSelection(e.currentTarget); mentionTokens.snapSelection(e.currentTarget); mentionPicker.current?.syncSelection(e.currentTarget); }}
          placeholder={secureInput.composerPlaceholder
            ?? (promptSuggestion.offered
              ? ""
              : pendingPrompt
                ? openQuestion.placeholder ?? t("Answer the request above to continue.")
                : idlePlaceholder ?? composerHint(commands.length > 0, composerDevice === "phone"))}
          enterKeyHint={composerDevice === "phone" ? "enter" : "send"}
          style={{
            color: capsulesActive ? "transparent" : "var(--ct-fg, #c9d1d9)",
            lineHeight: `${COMPOSER_MIN_HEIGHT}px`,
            // Margin, not padding: padding would feed back into the scrollHeight autosize.
            margin: composerLayout.editorPx > COMPOSER_MIN_HEIGHT ? "8px 0" : 0,
          }}
        />
        {promptSuggestion.offered && !secureInput.composerPlaceholder && (
          <PromptSuggestionOverlay
            turnKey={promptSuggestion.offered.turnKey}
            firstLine={promptSuggestion.firstLine}
            fullText={promptSuggestion.offered.text}
            descriptionId={suggestionDescId}
            coarsePointer={coarsePointer}
            onAccept={acceptPromptSuggestion}
          />
        )}
        <ComposerMentionHighlight tabId={tabId} draft={mentionTokens.draft} textarea={textareaRef} marginPx={composerLayout.editorPx > COMPOSER_MIN_HEIGHT ? 8 : 0} />
      </ComposerCapsuleField>
    </ComposerActions>
  );
  return (
    <ComposerDock mode={composerLayout.mode} ref={shellRef}>
      {/* The slot sits inside this tab's chat tree, so a moved node replaces a per-tab portal container and its React listener set. */}
      {contextSlot && <SlotContent target={contextSlot}>
        <ComposerContextHeader
          isActive={isActive}
          pluginError={pluginError}
          sessionIntent={sessionIntent}
          tabId={tabId}
          workspaceId={workspaceId}
          delayed={delayedMessages}
          heartbeats={systemHeartbeats}
          onEditDelayed={editDelayed}
          onDeleteDelayed={deleteDelayed}
          onScheduleDelayed={openScheduleModal}
          draftActive={input.length > 0}
          queueItems={queueItems}
          queueEditable={queueEditable}
        />
      </SlotContent>}
      {delayedModal?.kind === "create" && (
        <DelayedMessageModal
          target={delayedModal}
          busy={scheduleBusy}
          onClose={closeDelayedModal}
          onStash={(text) => void scheduleDraft(text, null)}
          onSubmit={(patch) => void scheduleDraft(patch.text, patch.scheduledAtMs, patch.recurrence)}
        />
      )}
      {delayedModal?.kind === "edit" && (() => {
        const id = delayedModal.message.id;
        return (
          <DelayedMessageModal
            key={id}
            target={delayedModal}
            busy={delayedBusyId === id}
            onClose={closeDelayedModal}
            onDelete={() => runOnDelayed(id, () => deleteDelayedMessage(id))}
            onSendNow={() => runOnDelayed(id, () => sendCurrentDelayedMessage(id, { load: () => listDelayedMessages(tabId), send: sendDelayedMessageNow }))}
            onSubmit={(patch) => runOnDelayed(id, () => updateDelayedMessage(id, patch))}
          />
        );
      })()}
      <div className="mb-2 flex flex-wrap items-center gap-1 pl-8 empty:hidden">
      {!compact && <ProviderCapabilityBadge tabId={tabId} />}
      </div>
      {secureInput.dock}
      <OpenQuestionContext.Provider value={openQuestion.provide}>{promptDock}</OpenQuestionContext.Provider>
      <div data-testid="composer-row" className="relative">
        {(composerLayout.scrolls || composerLayout.editorPx >= COMPOSER_MAX_HEIGHT) &&
          <ComposerExpandHandle onExpand={() => { setPickerOpen(false); setExpandedEditor(true); }} />}

        {expandedEditor && isActive
          ? <ExpandedComposer
              anchorRef={shellRef}
              onClose={closeExpandedEditor}
              headerStatus={dictation.phase !== "idle" ? <ExpandedDictationStatus phase={dictation.phase} /> : undefined}
            >
              {composerActions}
            </ExpandedComposer>
          : composerActions}
      </div>
    </ComposerDock>
  );
}

export const ChatComposer = memo(ChatComposerImpl, (a, b) =>
  a.tabId === b.tabId && a.tabProvider === b.tabProvider && a.pendingPrompt === b.pendingPrompt
  && a.attachments === b.attachments && a.addAttachments === b.addAttachments && a.removeAttachment === b.removeAttachment
  && a.clearAttachments === b.clearAttachments && a.handlePasteEvent === b.handlePasteEvent && a.onWillSendMessage === b.onWillSendMessage
  && a.addOptimistic === b.addOptimistic && a.updateOptimistic === b.updateOptimistic && a.observeChatSendStatus === b.observeChatSendStatus
  && a.showComposerError === b.showComposerError && a.accountRecheckKey === b.accountRecheckKey && a.replacement === b.replacement
  && a.promptDock === b.promptDock && a.idlePlaceholder === b.idlePlaceholder && a.awaitingFirstRunChoice === b.awaitingFirstRunChoice
  && a.inlineAttachmentSink === b.inlineAttachmentSink && a.pluginError === b.pluginError && a.sessionIntent === b.sessionIntent
  && a.contextSlot === b.contextSlot && a.queueItems === b.queueItems && a.queueEditable === b.queueEditable && a.isActive === b.isActive
  && a.sendUnavailableReason === b.sendUnavailableReason && a.remoteWaitState === b.remoteWaitState && a.remoteAuthority === b.remoteAuthority && a.remoteFilesWaitNotice === b.remoteFilesWaitNotice
);
