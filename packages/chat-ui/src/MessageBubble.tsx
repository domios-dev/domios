import React, { useState, useMemo, useCallback, useContext, useEffect, useLayoutEffect, useRef } from "react";
import { describeTurnStop, isBareTurnError, isOwnerTurnStop } from "./turnStopCopy";
import "./turnStop.css";
import type {
  ChatOrigin,
  NormalizedChatMessage as ChatMessage,
  TimelineItem,
} from "@codeterm/chat-core";
import { CONTEXT_EPOCH_BOUNDARY_TEXT, getLocale, guideQuestionLabel, hasYoutubeMarkers, isTabMarkerPlaceholderLabel, materializeToolEvent, msg, parseEmbedActionMessage, parseEmbedActionSegments, parseProviderErrorRemediation, readableSystemReminder, sentAnswerText, shortTabRef, systemOriginLabel, t, tp, userMessageAttachments } from "@codeterm/chat-core";
import {
  Send,            // generic chat (telegram / service)
  Settings,        // plugin_config (Configure card)
  Puzzle,          // plugin webhook fallback
  Info,
  BookOpen,
  CircleAlert,
  Square,
  StepForward,
} from "lucide-react";
import { ToolCallBubble } from "./ToolCallBubble";
import { retainStreamedCommandShell, toolPresentationKey } from "./toolPresentationState";
import { AttachmentStrip } from "./AttachmentStrip";
import { OrderedAttachmentContent } from "./OrderedAttachmentContent";
import { EnvelopeContent } from "./EnvelopeContent";
import { InlineAttachmentText } from "./AttachmentCapsule";
import { ReplyQuote } from "./ReplyQuote";
import { ThoughtLine } from "./toolcard/ThoughtLine";
import { ShellCommandItem } from "./ShellCommandItem";
import { ReminderCard } from "./codeterm/ReminderCard";
import { AutomationCard } from "./codeterm/AutomationCard";
import { AppAreaQuestionCard } from "./codeterm/AppAreaQuestionCard";
import { InboundReportCard } from "./codeterm/InboundReportCard";
import { InboundMessageCard } from "./codeterm/InboundMessageCard";
import { NeighborOriginHeader } from "./codeterm/NeighborOriginHeader";
import { CompactMessageContent } from "./codeterm/CompactMessageContent";
import { TaskStridesBlock } from "./TaskStridesBlock";
import { ChatNoticeCard } from "./ChatNoticeCard";
import { InboundActivityCard } from "./codeterm/InboundActivityCard";
import { parseCoordinationReport } from "./codeterm/coordinationReport";
import { communicationNeedsAttention } from "./codeterm/communicationPreview";
import { MessageSquareReply } from "lucide-react";
import { SystemInboundRow } from "./SystemInboundRow";
import { BoundedMessageContent } from "./BoundedMessageContent";
import { BoundedNoticeText } from "./BoundedNoticeText";
import { ChatRowUiScopeProvider, readChatRowUiValue, writeChatRowUiValue } from "./chatRowUiState";
import { CollapsibleMessageBody } from "./CollapsibleMessageBody";
import { COMMAND_OUTPUT_TAG, CommandOutput, commandOutputText } from "./CommandOutput";
import { ProviderErrorNotice } from "./ProviderErrorNotice";
import { MessageTimeFrame } from "./MessageTimeFrame";
import { messageRowTime } from "./messageRowTime";
import { formatCommunicationEndpoint, type PeerNameResolver, type TabNameResolver } from "./codeterm/templates";
import { useLiveTabName } from "./codeterm/TabNames";
import { ChevronIcon, PRE_WRAP_CLASS } from "./CodeBlock";
import {
  CommandBody,
  ImageBadge,
  LongArtifact,
  LONG_ARTIFACT_PREVIEW_MAX_HEIGHT,
  RichMarkdown,
  TEXT_WRAP_CLASS,
  isLargeArtifact,
  renderUserContent,
} from "./MarkdownBody";
import type { InteractiveAnswerHandler } from "./interactive/InteractiveQuestion";
import { pickUiFontScaleValue } from "./uiFontScale";
import { ToolOutputContent } from "./ToolOutputContent";
import { isImageOnlyToolOutput } from "./toolImageOutput";
import { ContextRequestCard } from "./ContextRequestCard";
import { WatcherVerdictCard } from "./WatcherVerdictCard";
import { hasLinkifiableUrl, LinkifiedText } from "./MarkdownLink";
import { hasCanonicalMentions } from "./codeterm/canonicalMentions";
import { LinkedText, PlanRefCards, type ResolvedChatPlanRef } from "./codeterm/LinkedText";
import { hasPlanRefs } from "./codeterm/planRefs";
import { hasEntityMarkers } from "./codeterm/entityMarkers";
import { useDsSegments } from "./blocks/useDsSegments";
import { DsRenderContext } from "./blocks/DsRenderContext";
import { EmbedActionChip } from "./blocks/EmbedActionChip";
import { ChatBlockMessageProvider } from "./blocks/ChatBlockHost";
import { normalizedTimelineMarker, TimelineMarkerRow } from "./timelineMarkers";
import { resolveTurnInterruptedMarker } from "./turnInterruptedModel";
import { resolveModelSwitchMarker } from "./modelSwitchModel";
import {
  hasMeaningfulToolResult,
  isRenderableMessage,
  structuredInboundFromMessage,
} from "./MessageBubble.helpers";

interface MessageBubbleProps {
  message: ChatMessage;
  streaming?: boolean;
  onContentLayout?: () => void;
  showTimestamp?: boolean;
  userFooter?: React.ReactNode;
  /** A system notice's own send state, shown in its header while the body stays collapsed. */
  noticeStatus?: React.ReactNode;
  /** Plain waiting notice shown on a parked inbound card even while collapsed. */
  noticeFooter?: React.ReactNode;
  userProgress?: React.ReactNode;
  /** The message still waits in the tab's queue (under the Queued divider). */
  queued?: boolean;
  item?: TimelineItem;
  isLatestFailedToolCall?: boolean;
  /** Route an interactive widget's answer back to the agent (existing send path). */
  onAnswerInteractive?: InteractiveAnswerHandler;
  /** Widget ids already answered — kept in the parent so they survive remounts. */
  answeredInteractiveIds?: Set<string>;
  /** When set, this user message arrived via a codeterm channel (cross-tab,
   *  Telegram, plugin webhook, Pebble, mesh, slash-command) and should render as a typed header
   *  instead of the default right-aligned "user" styling. */
  origin?: ChatOrigin;
  originAvatar?: React.ReactNode;
  /** When set, clicking the origin header focuses the source tab. */
  onOriginClick?: () => void;
  /** Resolve a tab id/short-id to a tab name for CodeTerm cards (e.g. "Sent to <name>"). */
  resolveTabName?: TabNameResolver;
  /** Resolve a mesh UUID/name to the peer's human instance name. */
  resolvePeerName?: PeerNameResolver;
  /** Focus a referenced Tab from a CodeTerm action card. */
  onFocusTab?: (tabRef: string) => void;
  /** Open the plan view for a plan, optionally focused on a task/section node. */
  onOpenPlan?: (planId: string, focusId?: string, focusKind?: "plan" | "task" | "section") => void;
  resolvePlanRef?: (planId: string, focusId?: string, focusKind?: "plan" | "task" | "section") => ResolvedChatPlanRef | null;
  fontScale?: number;
  /** `shell_command` decoration — re-run the command in the tab's PTY. */
  onRerunShellCommand?: (command: string) => void;
  /** `shell_command` decoration — surface the command's terminal output. */
  onJumpToShellCommand?: (message: ChatMessage) => void;
  onStopReminder?: (id: string) => void;
  /** Opens the Jobs view for a cron or blueprint delivery card. */
  onOpenJobs?: (origin?: Extract<ChatOrigin, { kind: "automation" }>) => void;
  /** Scroll to a quoted message; a user bubble's reply block calls it with the quoted id. */
  onJumpToMessage?: (messageId: string) => void;
  onRevealNeighborMessage?: (messageId: string) => void;
  /** Continue a turn that stopped at an output or turn limit. */
  onContinueTurn?: () => void;
  /** Runs a provider error's fix command in a new terminal. */
  onRunCommand?: (command: string) => void;
}

const ARCHIVED_SESSION_UNAVAILABLE_TEXT = msg("Earlier messages in this tab aren't available.");

function tabOriginTitle(origin: Extract<ChatOrigin, { kind: "tab" }>, resolveTabName?: TabNameResolver): string {
  const tabRef = shortTabRef(origin.tabIdShort);
  const resolved = tabRef ? resolveTabName?.(tabRef) : undefined;
  if (isTabMarkerPlaceholderLabel(origin.title)) return resolved ?? (tabRef || t("tab"));
  return origin.title.trim() || resolved || tabRef || t("tab");
}

function LiveInboundReportCard({ origin, resolveTabName, ...props }: Omit<React.ComponentProps<typeof InboundReportCard>, "sender"> & {
  origin: Extract<ChatOrigin, { kind: "tab" }>;
  resolveTabName?: TabNameResolver;
}) {
  const liveName = useLiveTabName(shortTabRef(origin.tabIdShort), resolveTabName);
  const name = tabOriginTitle(origin, liveName !== undefined ? () => liveName : resolveTabName);
  const sender = formatCommunicationEndpoint(origin.mesh ? `${name} @ ${origin.mesh}` : name);
  return <InboundReportCard {...props} sender={sender} />;
}

function LiveInboundMessageCard({ origin, resolveTabName, ...props }: Omit<React.ComponentProps<typeof InboundMessageCard>, "sender"> & {
  origin: Extract<ChatOrigin, { kind: "tab" }>;
  resolveTabName?: TabNameResolver;
}) {
  const liveName = useLiveTabName(shortTabRef(origin.tabIdShort), resolveTabName);
  const name = tabOriginTitle(origin, liveName !== undefined ? () => liveName : resolveTabName);
  const sender = formatCommunicationEndpoint(origin.mesh ? `${name} @ ${origin.mesh}` : name);
  return <InboundMessageCard {...props} sender={sender} />;
}

// Test-only render counter (opt-in: a harness sets window.__bubbleRenderCounts
// to {}). No-op in production — a single property read on window.
function recordBubbleRender(id: string): void {
  if (typeof window === "undefined") return;
  const counts = (window as { __bubbleRenderCounts?: Record<string, number> }).__bubbleRenderCounts;
  if (!counts) return;
  counts[id] = (counts[id] ?? 0) + 1;
}

const MessageBubbleContent = React.memo(function MessageBubbleContent({ message, streaming, onContentLayout, userFooter, noticeStatus, noticeFooter, userProgress, queued, item, origin, originAvatar, onOriginClick, resolveTabName, resolvePeerName, onFocusTab, onOpenPlan, resolvePlanRef, fontScale, onRerunShellCommand, onJumpToShellCommand, onStopReminder, onOpenJobs, onJumpToMessage, onRevealNeighborMessage, onContinueTurn, onRunCommand }: MessageBubbleProps) {
  const dsScope = useContext(DsRenderContext);
  const sourceIdentity = `${dsScope.authority}:${message.sourceSessionId ?? ""}:${message.sourceMessageId ?? message.id}:${message.contextEpoch ?? 0}`;
  const renderedText = message.content;
  const referenceSegments = useDsSegments(message.type === "assistant" ? renderedText : "", { id: `references:${sourceIdentity}`, trusted: dsScope.trusted && origin?.kind !== "neighbor" }, streaming ?? dsScope.streaming, dsScope.cancelled);
  recordBubbleRender(message.id);
  const isInboundCommunication = origin?.kind === "tab" || origin?.kind === "mesh" || origin?.kind === "pebble" || origin?.kind === "plugin" || message.inboundKind === "tab" || message.inboundKind === "report" || message.inboundKind === "mesh" || message.inboundKind === "pebble" || message.inboundKind === "plugin";
  const [startedPendingCommand] = useState(() => {
    const event = item?.kind === "tool" ? item.event : materializeToolEvent(message);
    return event ? retainStreamedCommandShell(event) : false;
  });
  const isToolOperation = item?.kind === "tool" || message.type === "tool_call" || message.type === "tool_result";
  const quietAgent = origin?.kind === "tab" || origin?.kind === "mesh" || message.inboundKind === "tab" || message.inboundKind === "report" || message.inboundKind === "mesh";
  const shouldAutoExpand = !isToolOperation && !startedPendingCommand && isInboundCommunication && (!quietAgent || communicationNeedsAttention(message, Boolean(quietAgent && parseCoordinationReport(message.content))));
  const persistKey = `tool:${toolPresentationKey(message, item)}`;
  const [expanded, setExpanded] = useState(() => {
    const persisted = readChatRowUiValue<boolean>(persistKey);
    return persisted ?? shouldAutoExpand;
  });
  const onContentLayoutRef = useRef(onContentLayout);
  onContentLayoutRef.current = onContentLayout;
  const didMountLayoutRef = useRef(false);
  const displayedText = message.type === "assistant" ? renderedText : message.content;
  const hasContinueAction = Boolean(onContinueTurn);
  useLayoutEffect(() => {
    if (!didMountLayoutRef.current) {
      didMountLayoutRef.current = true;
      return;
    }
    onContentLayoutRef.current?.();
  }, [
    sourceIdentity,
    displayedText,
    streaming,
    item,
    expanded,
    dsScope.trusted,
    dsScope.cancelled,
    message.type,
    message.systemSubtype,
    message.parsePending,
    message.attachments,
    message.segments,
    message.interactive,
    message.repeatCount,
    message.imageData,
    message.toolResult,
    message.toolInput,
    origin?.kind,
    userFooter,
    noticeStatus,
    noticeFooter,
    userProgress,
    queued,
    fontScale,
    hasContinueAction,
  ]);

  const renderedContent = useMemo(() => {
    if (message.type === "assistant") {
      const referenceText = !dsScope.trusted || origin?.kind === "neighbor" ? "" : referenceSegments.flatMap((segment) => segment.type === "markdown" ? [segment.text] : []).join("\n\n");
      return (
        <>
          <ChatBlockMessageProvider messageId={message.id}>
            <RichMarkdown text={renderedText} fontScale={fontScale} sourceIdentity={sourceIdentity} streaming={streaming} interactivePreviews={origin?.kind !== "neighbor"} />
          </ChatBlockMessageProvider>
          <PlanRefCards text={referenceText} onOpenPlan={onOpenPlan} resolvePlanRef={resolvePlanRef} />
        </>
      );
    }
    return null;
  }, [message.id, message.type, renderedText, fontScale, onOpenPlan, resolvePlanRef, streaming, origin?.kind, sourceIdentity, referenceSegments, dsScope.trusted, dsScope.cancelled, dsScope.streaming]);

  useEffect(() => {
    const persisted = readChatRowUiValue<boolean>(persistKey);
    if (persisted != null) {
      setExpanded(persisted);
      return;
    }
    setExpanded(shouldAutoExpand);
  }, [persistKey, shouldAutoExpand]);

  const setExpandedPersistent = useCallback((next: boolean) => {
    writeChatRowUiValue(persistKey, next);
    setExpanded(next);
  }, [persistKey]);

  const timelineMarker = normalizedTimelineMarker(message);
  if (timelineMarker != null && timelineMarker.kind !== "queued") {
    return <TimelineMarkerRow message={message} />;
  }

  if (!isRenderableMessage(message)) {
    return null;
  }

  if (message.type === "image") {
    if (message.imageData && message.imageMimeType) {
      return (
        <div className="mb-1.5 w-full min-w-0">
          <ToolOutputContent text={`data:${message.imageMimeType};base64,${message.imageData}`} />
        </div>
      );
    }
    return (
      <div className="mb-1.5 w-full min-w-0">
        <ImageBadge />
      </div>
    );
  }

  if (message.type === "context_request") {
    return <ContextRequestCard content={message.content} fontScale={fontScale} />;
  }

  if (message.type === "watcher_verdict") {
    return <WatcherVerdictCard content={message.content} />;
  }

  if (message.type === "user") {
    if (message.parsePending) {
      return (
        <div className="ct-chat-message-row ct-chat-message-row--user mb-3 w-full min-w-0">
          <div
            data-testid="chat-parse-skeleton"
            role="status"
            aria-label="Loading message"
            className="ct-chat-parse-skeleton rounded-lg border border-[var(--ct-border)] bg-[var(--ct-surface)] px-3 py-2.5 opacity-70"
          >
            <div className="h-2.5 w-24 rounded bg-[var(--ct-muted-fg)]/20" />
            <div className="mt-2 h-2.5 w-3/4 rounded bg-[var(--ct-muted-fg)]/15" />
          </div>
        </div>
      );
    }
    const attachments = message.attachments;
    const userText = pickUiFontScaleValue(fontScale, ["text-xs", "text-sm", "text-base", "text-lg"]);
    const structuredInbound = structuredInboundFromMessage(message);
    const effectiveOrigin = origin ?? structuredInbound?.origin;
    const inboundKind = structuredInbound?.kind;
    const guideQuestion = !effectiveOrigin && !message.inboundKind && !attachments?.length
      ? guideQuestionLabel(message.content) : null;

    if (guideQuestion) {
      return (
        <div className="mb-3 w-full min-w-0">
          <div className="ct-card ct-card--static mx-auto w-fit max-w-full" role="group" aria-label="Question from the Guide">
            <div className="ct-card__head gap-2.5">
              <span className="ct-card__icon size-[24px]!"><BookOpen size={14} aria-hidden="true" /></span>
              <div className="min-w-0">
                <div className="ct-card__meta">Question from the Guide</div>
                <div className={`${userText} ${TEXT_WRAP_CLASS}`}>{guideQuestion}</div>
              </div>
            </div>
          </div>
          {userFooter}
        </div>
      );
    }

    if (effectiveOrigin?.kind === "system" && effectiveOrigin.context === "provider-handoff") {
      const provider = message.routing?.label ?? message.fromLabel;
      const model = message.routing?.model ?? message.fromModel;
      const title = provider ? t("Continued on {target}", { target: [provider, model].filter(Boolean).join(" · ") }) : t("Continued on another provider");
      return (
        <div className="mb-3 w-full min-w-0 text-xs text-[var(--ct-muted-fg)]">
          <div role="separator" aria-label={title} className="flex min-w-0 items-center gap-3">
            <span aria-hidden="true" className="h-px flex-1 bg-[var(--ct-border)]" />
            <span className="max-w-[70%] text-center">{title}</span>
            <span aria-hidden="true" className="h-px flex-1 bg-[var(--ct-border)]" />
          </div>
          <details className="mt-1">
            <summary className="cursor-pointer">Details</summary>
            <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono [overflow-wrap:anywhere]">{message.content}</pre>
          </details>
        </div>
      );
    }

    if (effectiveOrigin?.kind === "system_prompt") {
      return (
        <ChatNoticeCard
          testId="chat-system-prompt-card"
          tone="var(--ct-green)"
          icon={<Info size={14} strokeWidth={2} aria-hidden="true" />}
          title={t("System prompt")}
          subtitle={t("This is the shell system prompt.")}
          expanded={expanded}
          onToggle={() => setExpandedPersistent(!expanded)}
          bodyClassName={`${userText} ${TEXT_WRAP_CLASS}`}
        >
          <CompactMessageContent segments={message.segments} text={message.content} fontScale={fontScale} onOpenPlan={onOpenPlan} resolvePlanRef={resolvePlanRef} collapseAfter={Number.POSITIVE_INFINITY} />
        </ChatNoticeCard>
      );
    }

    if (effectiveOrigin?.kind === "system" && effectiveOrigin.context === "inbound-digest") {
      return <InboundActivityCard
        message={message} peerName={t("Agent exchange")} testId="chat-inbound-digest"
        title={t("Agent exchange")} askTitle="Agent exchange" askKind="inbound digest" askSummary="" summary=""
        visual={{ glyph: MessageSquareReply, color: "var(--ct-muted-fg)", label: t("inbound") }}
        expanded={expanded} onToggle={() => setExpandedPersistent(!expanded)} statusSlot={noticeStatus} primaryContent={noticeFooter}
      >
        <CompactMessageContent segments={message.segments} text={message.content} fontScale={fontScale} onOpenPlan={onOpenPlan} resolvePlanRef={resolvePlanRef} collapseAfter={Number.POSITIVE_INFINITY} />
      </InboundActivityCard>;
    }
    if (effectiveOrigin?.kind === "system") {
      const curatorStarted = effectiveOrigin.context
        ? /^curator:round_started:(\d+)$/.exec(effectiveOrigin.context) : null;
      const reminder = readableSystemReminder(message.content);
      return (
        <SystemInboundRow
          title={curatorStarted ? t("Curator round {round} started", { round: curatorStarted[1] }) : systemOriginLabel(effectiveOrigin.context)}
          subtitle={reminder?.title}
          expanded={expanded}
          onToggle={() => setExpandedPersistent(!expanded)}
          bodyClassName={`${userText} ${TEXT_WRAP_CLASS}`}
          status={noticeStatus}
          footer={noticeFooter}
        >
          {reminder && reminder.sections.some((section) => section.taskStrides)
            ? reminder.sections.map((section, index) => section.taskStrides
              ? (
                <TaskStridesBlock
                  key={index}
                  block={section.taskStrides}
                  renderBody={(body) => (
                    <RichMarkdown text={body} fontScale={fontScale} planLinks={{ onOpenPlan, resolvePlanRef }} />
                  )}
                />
              )
              : (
                <CompactMessageContent
                  key={index}
                  text={section.body}
                  fontScale={fontScale}
                  onOpenPlan={onOpenPlan}
                  resolvePlanRef={resolvePlanRef}
                  collapseAfter={Number.POSITIVE_INFINITY}
                />
              ))
            : reminder
              ? <CompactMessageContent text={reminder.text} fontScale={fontScale} onOpenPlan={onOpenPlan} resolvePlanRef={resolvePlanRef} collapseAfter={Number.POSITIVE_INFINITY} />
              : <CompactMessageContent segments={message.segments} text={message.content} fontScale={fontScale} onOpenPlan={onOpenPlan} resolvePlanRef={resolvePlanRef} collapseAfter={Number.POSITIVE_INFINITY} />}
        </SystemInboundRow>
      );
    }

    if (effectiveOrigin?.kind === "automation") {
      const tabSender = effectiveOrigin.source === "utility" || effectiveOrigin.report;
      return (
        <AutomationCard
          origin={effectiveOrigin}
          onOpen={tabSender ? onOriginClick : onOpenJobs ? () => onOpenJobs(effectiveOrigin) : undefined}
          openLabel={tabSender ? "Open tab" : "Open job"}
        >
          <CompactMessageContent segments={message.segments} text={message.content} fontScale={fontScale} onOpenPlan={onOpenPlan} resolvePlanRef={resolvePlanRef} collapseAfter={Number.POSITIVE_INFINITY} />
        </AutomationCard>
      );
    }

    if (effectiveOrigin?.kind === "reminder") {
      return (
        <ReminderCard
          whoSet={effectiveOrigin.whoSet}
          model={effectiveOrigin.model}
          setAt={effectiveOrigin.setAt}
          fireAt={effectiveOrigin.fireAt}
          id={effectiveOrigin.id}
          everyMs={effectiveOrigin.everyMs}
          nextAt={effectiveOrigin.nextAt}
          skippedTicks={effectiveOrigin.skippedTicks}
          onStop={onStopReminder}
          body={message.content}
        />
      );
    }

    if (effectiveOrigin?.kind === "app") {
      return (
        <AppAreaQuestionCard
          message={message}
          origin={effectiveOrigin}
          fontScale={fontScale}
        />
      );
    }

    if (effectiveOrigin?.kind === "tab" && effectiveOrigin.report) {
      return (
        <LiveInboundReportCard
          origin={effectiveOrigin}
          resolveTabName={resolveTabName}
          message={message}
          expanded={expanded}
          onToggle={() => setExpandedPersistent(!expanded)}
          onFocusTab={onOriginClick}
          onOpenPlan={onOpenPlan}
          resolvePlanRef={resolvePlanRef}
          fontScale={fontScale}
          queued={queued}
          statusSlot={noticeStatus ?? (queued ? <span>{t("Queued")}</span> : undefined)}
          waitingNotice={noticeFooter}
        />
      );
    }

    if (effectiveOrigin?.kind === "tab") {
      return (
        <LiveInboundMessageCard
          origin={effectiveOrigin}
          resolveTabName={resolveTabName}
          message={message}
          model={effectiveOrigin.model}
          channel={inboundKind === "mesh" || effectiveOrigin.mesh ? "mesh" : "tab"}
          expanded={expanded}
          onToggle={() => setExpandedPersistent(!expanded)}
          onFocusTab={onOriginClick}
          onOpenPlan={onOpenPlan}
          resolvePlanRef={resolvePlanRef}
          fontScale={fontScale}
          statusSlot={noticeStatus ?? (queued ? <span>{t("Queued")}</span> : undefined)}
          waitingNotice={noticeFooter}
        />
      );
    }

    if (effectiveOrigin?.kind === "mesh") {
      const peerName = resolvePeerName?.(effectiveOrigin.peerId) ?? effectiveOrigin.peerId;
      const label = effectiveOrigin.label?.trim();
      const sender = label ? `${label} @ ${peerName}` : peerName;
      return (
        <InboundMessageCard
          message={message}
          sender={sender}
          model={effectiveOrigin.model}
          channel="mesh"
          expanded={expanded}
          onToggle={() => setExpandedPersistent(!expanded)}
          onFocusTab={onOriginClick}
          onOpenPlan={onOpenPlan}
          resolvePlanRef={resolvePlanRef}
          fontScale={fontScale}
          statusSlot={noticeStatus ?? (queued ? <span>{t("Queued")}</span> : undefined)}
          waitingNotice={noticeFooter}
        />
      );
    }

    // codeterm channel (Telegram, plugin, Pebble, neighbor) or wraps slash-commands.
    const commandOutput = effectiveOrigin?.kind === "command" && !message.content.trim() ? commandOutputText(effectiveOrigin.commands) : null;
    if (commandOutput !== null) return <CommandOutput text={commandOutput} fontScale={fontScale} sourceIdentity={sourceIdentity} />;

    // The bubble already names the command, so a header above it would draw it twice.
    const originHeader = effectiveOrigin && effectiveOrigin.kind !== "command" ? (() => {
      if (effectiveOrigin.kind === "neighbor") return <NeighborOriginHeader origin={effectiveOrigin} onRevealMessage={onRevealNeighborMessage} />;
      const OriginIcon =
        effectiveOrigin.kind === "plugin_config" ? Settings :
        effectiveOrigin.kind === "plugin"       ? Puzzle :
        Send;
      const label =
        // i18n-ignore: proper messaging service brand name
        effectiveOrigin.kind === "telegram"     ? `Telegram · ${effectiveOrigin.userId.slice(0, 12)}` :
        effectiveOrigin.kind === "pebble"       ? t("Pebble") :
        effectiveOrigin.kind === "plugin"       ? effectiveOrigin.name || effectiveOrigin.pluginId :
        effectiveOrigin.kind === "plugin_config"? t("Configure · {name}", { name: effectiveOrigin.name }) :
        `${effectiveOrigin.service} · ${effectiveOrigin.userId.slice(0, 12)}`;
      return (
        <button
          type="button"
          onClick={onOriginClick}
          disabled={!onOriginClick}
          className="mb-1 flex items-center gap-1.5 text-[11.5px] font-medium"
          style={{
            color: "color-mix(in srgb, var(--ct-accent) 72%, var(--ct-muted-fg))",
            cursor: onOriginClick ? "pointer" : "default",
            background: "transparent",
            border: "none",
            padding: 0,
          }}
          title={onOriginClick ? t("Click to focus source Tab") : undefined}
        >
          {effectiveOrigin.kind === "plugin" ? (originAvatar ?? <Puzzle size={12} aria-hidden="true" />) : <OriginIcon size={12} aria-hidden="true" />}
          <span>{label}</span>
        </button>
      );
    })() : null;

    const appearanceContext = !effectiveOrigin && message.content.startsWith("Make me a new look for ")
      ? /\n\n<context>\nAppearance Lab · for ([^\n]+)\nInstallation: [^\n]+\nCurrent look: [^\n]*\nSee domios docs APPEARANCE[^\n]*\n<\/context>\s*$/.exec(message.content) : null;
    const rawUserContent = appearanceContext ? message.content.slice(0, appearanceContext.index) : message.content;
    const segmentedEmbedAction = !effectiveOrigin && message.segments ? parseEmbedActionSegments(message.segments) : null;
    const embedAction = !effectiveOrigin && !message.segments ? parseEmbedActionMessage(rawUserContent) : null;
    const embedActionMeta = segmentedEmbedAction?.meta ?? embedAction?.meta ?? null;
    const userSegments = segmentedEmbedAction ? segmentedEmbedAction.segments : message.segments;
    const userContent = embedAction ? embedAction.visibleText : rawUserContent;
    const userAttachments = message.segments ? { text: userContent, images: attachments ?? [], files: [], inline: null, reply: null } : userMessageAttachments(userContent, attachments);
    const renderUserText = (content: string) => {
      if (effectiveOrigin?.kind === "neighbor") return <RichMarkdown text={content} sourceIdentity={sourceIdentity} streaming={streaming} interactivePreviews={false} localArtifacts={false} fontScale={fontScale} />;
      if (effectiveOrigin?.kind === "telegram") return <RichMarkdown text={content} sourceIdentity={sourceIdentity} streaming={streaming} interactivePreviews={false} fontScale={fontScale} />;
      if (effectiveOrigin?.kind === "command") return <CommandBody commands={effectiveOrigin.commands} body={message.content} />;
      const renderText = (text: string) => hasPlanRefs(text) || hasCanonicalMentions(text) || hasYoutubeMarkers(text) || hasEntityMarkers(text)
        ? <LinkedText text={text} onOpenPlan={onOpenPlan} resolvePlanRef={resolvePlanRef} /> : <LinkifiedText text={text} />;
      if (message.segments) return renderUserContent(content, false, renderText);
      const userAttachments = userMessageAttachments(content, attachments);
      const visibleUserContent = userAttachments.text;
      const text = userAttachments.inline ? (
          <InlineAttachmentText segments={userAttachments.inline} renderText={renderInlineUserText} attachmentNames={message.attachmentNames} />
        ) : (
          visibleUserContent ? renderUserContent(visibleUserContent, true, renderText) : null
        );

      return <>
        {userAttachments.files.length > 0 && <AttachmentStrip images={[]} files={userAttachments.files} captioned={Boolean(visibleUserContent.trim())} />}
        {text}
      </>;
    };
    const renderInlineUserText = (content: string) => {
      if (effectiveOrigin?.kind === "neighbor" || effectiveOrigin?.kind === "telegram") {
        return <RichMarkdown text={content} inlineParagraphs sourceIdentity={sourceIdentity} streaming={streaming} interactivePreviews={false} localArtifacts={effectiveOrigin.kind !== "neighbor"} fontScale={fontScale} />;
      }
      if (effectiveOrigin?.kind === "command") return renderUserText(content);
      return <LinkedText text={content} onOpenPlan={onOpenPlan} resolvePlanRef={resolvePlanRef} />;
    };

    const reply = userAttachments.reply;
    const quotedId = reply?.reply;
    const userBubbleInner = (
      <>
        {reply && (
          <ReplyQuote
            label={reply.label ?? t("Quote")}
            excerpt={reply.excerpt ?? ""}
            reference={quotedId}
            onOpen={onJumpToMessage && quotedId ? () => onJumpToMessage(quotedId) : undefined}
          />
        )}
        {userProgress ?? (userSegments
        ? <EnvelopeContent segments={userSegments} attachments={attachments} renderText={renderUserText} renderInlineText={renderInlineUserText} onJumpToMessage={onJumpToMessage} attachmentNames={message.attachmentNames} />
          : <OrderedAttachmentContent content={userContent} attachments={attachments} renderText={renderUserText} renderInlineText={renderInlineUserText} attachmentNames={message.attachmentNames} />)}
        {embedActionMeta && <EmbedActionChip meta={embedActionMeta} />}
      </>
    );

    return (
      <div className="ct-chat-message-row ct-chat-message-row--user mb-3 w-full min-w-0">
        <div className="ct-chat-message-column w-full min-w-0">
          <div className="group flex w-full min-w-0">
            <div className="relative min-w-0 w-full">
              {originHeader}
              {appearanceContext && <div className="ct-appearance-origin">{t("from Appearance Lab · for {target}", { target: appearanceContext[1] })}</div>}
              <div data-testid="user-bubble-row" className="ct-user-bubble-row relative ml-auto w-fit max-w-full min-w-0">
                <BoundedMessageContent
                  collapsedHeight={`${LONG_ARTIFACT_PREVIEW_MAX_HEIGHT}px`}
                  stateKey={`user:${sourceIdentity}`}
                  role="group"
                  aria-label={t("User message")}
                  className={`ct-user-bubble${effectiveOrigin ? " ct-user-bubble--relayed" : ""} min-w-0 ${userText} select-text cursor-text ${TEXT_WRAP_CLASS}`}
                >
                  <DsRenderContext.Provider value={{ authority: sourceIdentity, trusted: dsScope.trusted && effectiveOrigin?.kind !== "neighbor", streaming: streaming ?? dsScope.streaming, cancelled: dsScope.cancelled }}>{userBubbleInner}</DsRenderContext.Provider>
                </BoundedMessageContent>
                {userFooter}
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (message.type === "assistant" && !streaming && isBareTurnError(message.content)) {
    return <TurnStopNotice content={message.content} repeatCount={message.repeatCount} onContinueTurn={onContinueTurn} />;
  }

  if (message.type === "assistant") {
    const assistantText = pickUiFontScaleValue(fontScale, ["text-xs", "text-sm", "text-base", "text-lg"]);
    return (
      <div className="ct-chat-message-row ct-chat-message-row--agent mb-3 w-full min-w-0">
        <div className="ct-chat-message-column relative w-full min-w-0">
          <CollapsibleMessageBody
            streaming={Boolean(streaming)}
            contentLength={message.content.length}
            resetKey={sourceIdentity}
            className={`min-w-0 max-w-full ${assistantText} leading-relaxed select-text cursor-text ${TEXT_WRAP_CLASS}`}
            style={{ color: "var(--ct-fg)" }}
          >
            {renderedContent}
          </CollapsibleMessageBody>
        </div>
      </div>
    );
  }

  if (message.type === "system" || message.type === "local_command") {
    if (message.systemSubtype === "api_error") {
      const remediation = parseProviderErrorRemediation(message.toolInput);
      if (remediation) {
        return <ProviderErrorNotice remediation={remediation} repeatCount={message.repeatCount} onRetry={remediation.retry ? onContinueTurn : undefined} onRunCommand={onRunCommand} />;
      }
      return (
        <div role="alert" aria-label="Provider API error" data-repeat-count={message.repeatCount && message.repeatCount > 1 ? message.repeatCount : undefined} className="mb-2 flex w-full items-start gap-2 rounded-md border p-3 text-sm" style={{ color: "var(--ct-red)", borderColor: "var(--ct-red)" }}>
          <div className="min-w-0 flex-1"><BoundedNoticeText text={message.content} /></div>
          {message.repeatCount && message.repeatCount > 1 && <span className="ct-turn-stop__count" data-testid="chat-turn-stop-count" aria-label={tp("Occurred {count} time", "Occurred {count} times", message.repeatCount)}>×{message.repeatCount}</span>}
        </div>
      );
    }
    if (message.systemSubtype === "turn_stop_reason") {
      const toolInput = message.toolInput && typeof message.toolInput === "object"
        ? message.toolInput as { stopReason?: unknown; reason?: unknown; sentQueued?: unknown }
        : undefined;
      return <TurnStopNotice
        reason={typeof toolInput?.stopReason === "string" ? toolInput.stopReason : undefined}
        structuredReason={typeof toolInput?.reason === "string" ? toolInput.reason : undefined}
        content={message.content}
        repeatCount={message.repeatCount}
        onContinueTurn={onContinueTurn}
        sentQueued={typeof toolInput?.sentQueued === "number" ? toolInput.sentQueued : undefined}
      />;
    }
    if (message.systemSubtype === "runtime_warning" || message.systemSubtype === "provider_retry") {
      return <TurnStopNotice
        reason={message.systemSubtype}
        content={message.content}
        repeatCount={message.repeatCount}
        toneOverride="warning"
      />;
    }
    if (message.systemSubtype === "automatic_retry") {
      const at = message.toolInput?.retryAtMs;
      const date = typeof at === "number" && Number.isFinite(at) ? new Date(at) : null;
      const time = date && Number.isFinite(date.getTime())
        ? date.toDateString() === new Date().toDateString()
          ? date.toLocaleTimeString(getLocale(), { hour: "2-digit", minute: "2-digit" })
          : date.toLocaleString(getLocale(), { dateStyle: "short", timeStyle: "short" })
        : null;
      return <p role="status" className="mb-2 text-xs text-[var(--ct-muted-fg)]">{time
        ? t("Automatic retry scheduled for {time}", { time }) : message.content}</p>;
    }
    if (message.systemSubtype === "recovery_stopped") {
      // Only the stop the person can act on now asks for a step; an older one is plain history.
      const nextStep = onContinueTurn && typeof message.toolInput?.nextStep === "string" ? message.toolInput.nextStep : null;
      return (
        <div
          role="status"
          data-testid="chat-recovery-stopped"
          data-repeat-count={message.repeatCount && message.repeatCount > 1 ? message.repeatCount : undefined}
          className="mb-2 flex w-full min-w-0 items-center gap-2 text-xs"
          style={{ color: "var(--ct-muted-fg)" }}
        >
          <span
            aria-hidden="true"
            className="h-1.5 w-1.5 shrink-0 rounded-full"
            style={{ background: onContinueTurn ? "color-mix(in srgb, var(--ct-red, #f85149) 78%, var(--ct-muted-fg))" : "var(--ct-muted-fg)" }}
          />
          <span className="min-w-0 flex-1 break-words">{message.content}{nextStep && ` ${nextStep}`}</span>
          {message.repeatCount && message.repeatCount > 1 && (
            <span className="ct-turn-stop__count" data-testid="chat-turn-stop-count" aria-label={tp("Occurred {count} time", "Occurred {count} times", message.repeatCount)}>×{message.repeatCount}</span>
          )}
          {onContinueTurn && (
            <button type="button" className="ct-btn ct-btn-ghost ct-btn-compact" onClick={onContinueTurn}>
              Retry
            </button>
          )}
        </div>
      );
    }
    if (message.systemSubtype === "archived_session_unavailable") {
      // The owner reads one calm line; the daemon's code and error chain stay in Details for diagnosis.
      return (
        <div role="status" aria-label={t(ARCHIVED_SESSION_UNAVAILABLE_TEXT)} data-testid="chat-archived-unavailable"
          className="mb-2 w-full min-w-0 text-xs" style={{ color: "var(--ct-muted-fg)" }}>
          <p>{t(ARCHIVED_SESSION_UNAVAILABLE_TEXT)}</p>
          <details className="mt-1">
            <summary className="cursor-pointer">Details</summary>
            <pre className="mt-1 max-h-48 select-text overflow-auto whitespace-pre-wrap break-words font-mono [overflow-wrap:anywhere]">{message.content}</pre>
          </details>
        </div>
      );
    }
    if (message.systemSubtype === "archived_visit_truncated") {
      const label = t("Earlier messages from this session were not kept in the local archive.");
      return (
        <div
          role="separator"
          aria-label={label}
          data-testid="chat-archived-truncated"
          className="mb-3 flex w-full min-w-0 items-center gap-3"
          style={{ color: "var(--ct-muted-fg)" }}
        >
          <span className="h-px flex-1" style={{ background: "var(--ct-border)" }} />
          <span className="max-w-[70%] text-center text-[11px]">{label}</span>
          <span className="h-px flex-1" style={{ background: "var(--ct-border)" }} />
        </div>
      );
    }
    if (message.systemSubtype === "archived_visit_cutoff") {
      const label = t("The answer was cut off by the provider switch.");
      return (
        <div
          role="separator"
          aria-label={label}
          data-testid="chat-archived-cutoff"
          className="mb-3 flex w-full min-w-0 items-center gap-3"
          style={{ color: "var(--ct-muted-fg)" }}
        >
          <span className="h-px flex-1" style={{ background: "var(--ct-border)" }} />
          <span className="max-w-[70%] text-center text-[11px]">{label}</span>
          <span className="h-px flex-1" style={{ background: "var(--ct-border)" }} />
        </div>
      );
    }
    if (message.systemSubtype === "context_epoch_boundary") {
      const boundaryLabel = !message.content || message.content === CONTEXT_EPOCH_BOUNDARY_TEXT
        ? t("Context cleared. The messages above stay here, but the agent no longer sees them.")
        : message.content;
      return (
        <div
          role="separator"
          aria-label={boundaryLabel}
          data-testid="chat-context-epoch-divider"
          data-context-epoch={message.contextEpoch}
          className="mb-3 flex w-full min-w-0 items-center gap-3"
          style={{ color: "var(--ct-muted-fg)" }}
        >
          <span className="h-px flex-1" style={{ background: "var(--ct-border)" }} />
          <span className="max-w-[70%] text-center text-[11px]">{boundaryLabel}</span>
          <span className="h-px flex-1" style={{ background: "var(--ct-border)" }} />
        </div>
      );
    }
    const interruptedMarker = resolveTurnInterruptedMarker(message);
    if (interruptedMarker) {
      return (
        <div
          role="separator"
          aria-label={interruptedMarker.accessibleName}
          data-testid="chat-turn-interrupted-marker"
          data-interrupt-reason={interruptedMarker.reason}
          className="mb-3 flex w-full min-w-0 items-center gap-3"
          style={{ color: "var(--ct-muted-fg)" }}
        >
          <span className="h-px flex-1" style={{ background: "var(--ct-border)" }} />
          <span className="max-w-[70%] truncate text-center text-[11px]">{interruptedMarker.label}</span>
          <span className="h-px flex-1" style={{ background: "var(--ct-border)" }} />
        </div>
      );
    }
    const modelSwitchMarker = resolveModelSwitchMarker(message);
    if (modelSwitchMarker) {
      return (
        <div
          role="separator"
          aria-label={modelSwitchMarker.accessibleName}
          data-testid="chat-model-switch-marker"
          data-model-switch-action={modelSwitchMarker.action}
          className="mb-3 flex w-full min-w-0 items-center gap-3"
          style={{ color: "var(--ct-muted-fg)" }}
        >
          <span className="h-px flex-1" style={{ background: "var(--ct-border)" }} />
          <span className="max-w-[70%] truncate text-center text-[11px]">{modelSwitchMarker.label}</span>
          <span className="h-px flex-1" style={{ background: "var(--ct-border)" }} />
        </div>
      );
    }
    if (message.content && (message.tagName === COMMAND_OUTPUT_TAG || message.systemSubtype === "compact_boundary")) {
      return <CommandOutput text={message.content} fontScale={fontScale} sourceIdentity={sourceIdentity} />;
    }
    const label = message.tagName || message.toolTitle || message.systemSubtype || t("system");
    const isCaveat = message.tagName === "local-command-caveat";
    const isSkillContext = message.systemSubtype === "skill_context";
    const isCompactSummary = message.systemSubtype === "compact_summary" || message.isCompactSummary === true;
    const isAgentInstructions = message.systemSubtype === "agent_instructions";
    const isEnvironmentContext = message.systemSubtype === "environment_context";
    if (isCompactSummary) {
      return (
        <LongArtifact
          label={t("Session continued from summary")}
          text={message.content}
          expanded={expanded}
          onToggle={() => setExpandedPersistent(!expanded)}
          markdown
        />
      );
    }
    if (isAgentInstructions || isEnvironmentContext) {
      return (
        <LongArtifact
          label={isEnvironmentContext ? t("Environment context") : t("System context")}
          text={message.content}
          expanded={expanded}
          onToggle={() => setExpandedPersistent(!expanded)}
          markdown
        />
      );
    }
    if (isSkillContext || isLargeArtifact(message.content)) {
      return (
        <LongArtifact
          label={isSkillContext ? t("skill context") : label}
          text={message.content}
          expanded={expanded}
          onToggle={() => setExpandedPersistent(!expanded)}
          markdown={isSkillContext || /\.md\b/i.test(label)}
        />
      );
    }
    if (!isCaveat && message.content) {
      return (
        <div className="mb-1.5 w-full min-w-0">
          <ThoughtLine
            text={message.content}
            label={label}
            testId="chat-system-meta"
            expanded={expanded}
            onToggle={setExpandedPersistent}
          />
        </div>
      );
    }
    return (
      <div className="mb-2 w-full min-w-0">
        <div
          className="inline-flex max-w-full min-w-0 flex-col gap-1 rounded-md px-2.5 py-1.5 text-xs border"
          style={{
            background: isCaveat
              ? "color-mix(in srgb, var(--ct-yellow, #d29922) 7%, var(--ct-surface, #161b22) 93%)"
              : "var(--ct-surface)",
            borderColor: isCaveat
              ? "color-mix(in srgb, var(--ct-yellow, #d29922) 25%, transparent)"
              : "color-mix(in srgb, var(--ct-muted-fg, #8b949e) 20%, transparent)",
            color: "var(--ct-muted-fg)",
          }}
        >
          <span
            className="inline-flex items-center gap-1.5 font-mono text-[11px]"
            style={{ color: isCaveat ? "var(--ct-yellow, #d29922)" : "var(--ct-accent, #58a6ff)" }}
          >
            <Info size={12} strokeWidth={2} />
            {label}
          </span>
          {message.content && (
            <pre className={`${PRE_WRAP_CLASS} font-mono m-0 select-text`} style={{ color: "var(--ct-fg)" }}>
              <LinkifiedText text={message.content} />
            </pre>
          )}
        </div>
      </div>
    );
  }

  if (item?.kind === "tool" && item.event.agents) {
    return (
      <ToolCallBubble
        event={item.event}
        expanded={expanded}
        onToggle={setExpandedPersistent}
        resolveTabName={resolveTabName}
        resolvePeerName={resolvePeerName}
        onFocusTab={onFocusTab}
        onOpenPlan={onOpenPlan}
        resolvePlanRef={resolvePlanRef}
        fontScale={fontScale}
      />
    );
  }

  if (message.type === "tool_call") {
    return (
        <ToolCallBubble
          event={item?.kind === "tool" ? item.event : undefined}
          message={item?.kind === "tool" ? undefined : message}
          expanded={expanded}
          onToggle={setExpandedPersistent}
          resolveTabName={resolveTabName}
          resolvePeerName={resolvePeerName}
          onFocusTab={onFocusTab}
          onOpenPlan={onOpenPlan}
          resolvePlanRef={resolvePlanRef}
          fontScale={fontScale}
        />
    );
  }

  if (message.type === "tool_result") {
    if (!hasMeaningfulToolResult(message.content)) return null;
    const standaloneResult = message.toolResult || message.content;
    if (isImageOnlyToolOutput(standaloneResult)) {
      return (
        <div className="mb-1.5 w-full min-w-0 pl-4">
          <ToolOutputContent text={standaloneResult} />
        </div>
      );
    }
    if (isLargeArtifact(message.content)) {
      return (
        <LongArtifact
          label={t("tool result")}
          text={message.content}
          expanded={expanded}
          onToggle={() => setExpandedPersistent(!expanded)}
        />
      );
    }
    const contentLines = message.content.split("\n");
    const preview = contentLines.slice(0, 2).join("\n");
    const hasMore = contentLines.length > 2;

    const linkedPreview = hasLinkifiableUrl(preview);

    return (
      <div className="mb-1.5 w-full min-w-0 pl-4">
        {linkedPreview ? (
          <div
            onClick={(event) => {
              const target = event.target as Element;
              if (typeof target.closest === "function" && !target.closest("button, a")) {
                setExpandedPersistent(!expanded);
              }
            }}
            className="inline-flex max-w-full min-w-0 cursor-pointer items-start gap-1.5 text-left rounded-md px-2.5 py-1 text-xs transition-colors duration-150 hover:brightness-110 sm:max-w-md"
            style={{ color: "var(--ct-muted-fg)" }}
          >
            <button
              type="button"
              aria-expanded={expanded}
              aria-label={expanded ? t("Collapse tool result") : t("Expand tool result")}
              onClick={() => setExpandedPersistent(!expanded)}
              className="opacity-40 flex-shrink-0 mt-0.5 text-[10px]"
            >
              {"\u2192"}
            </button>
            <span
              className="opacity-80 font-mono text-[11px] overflow-hidden"
              style={{ display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical" as const }}
            >
              <LinkifiedText text={preview} />
              {hasMore && !expanded ? "..." : ""}
            </span>
            {hasMore && <ChevronIcon expanded={expanded} className="ml-1 mt-0.5 opacity-40" />}
          </div>
        ) : (
          <button
            onClick={() => setExpandedPersistent(!expanded)}
            className="inline-flex max-w-full min-w-0 items-start gap-1.5 text-left rounded-md px-2.5 py-1 text-xs transition-colors duration-150 hover:brightness-110 sm:max-w-md"
            style={{
              color: "var(--ct-muted-fg)",
            }}
          >
            <span className="opacity-40 flex-shrink-0 mt-0.5 text-[10px]">{"\u2192"}</span>
            <span
              className="opacity-60 font-mono text-[11px] overflow-hidden"
              style={{ display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical" as const }}
            >
              {preview}
              {hasMore && !expanded ? "..." : ""}
            </span>
            {hasMore && <ChevronIcon expanded={expanded} className="ml-1 mt-0.5 opacity-40" />}
          </button>
        )}
        {expanded && (
          <div className="mt-1 ml-4 max-w-full min-w-0">
            <ToolOutputContent text={standaloneResult} maxHeight="12rem" />
          </div>
        )}
      </div>
    );
  }

  if (message.type === "thinking") {
    return (
      <div className="mb-1.5 w-full min-w-0">
        <ThoughtLine text={message.content} streaming={streaming} expanded={expanded} onToggle={setExpandedPersistent} />
      </div>
    );
  }

  // Shell command — first-class command item with VS Code-style decorations.
  if (message.type === "shell_command") {
    return (
      <ShellCommandItem
        message={message}
        onRerun={onRerunShellCommand}
        onJump={onJumpToShellCommand}
      />
    );
  }

  if (message.type === "status") {
    if (message.systemSubtype === "turn_stop_reason") {
      const toolInput = message.toolInput && typeof message.toolInput === "object"
        ? message.toolInput as { stopReason?: unknown; reason?: unknown; sentQueued?: unknown }
        : undefined;
      return <TurnStopNotice
        reason={typeof toolInput?.stopReason === "string" ? toolInput.stopReason : undefined}
        structuredReason={typeof toolInput?.reason === "string" ? toolInput.reason : undefined}
        content={message.content}
        repeatCount={message.repeatCount}
        onContinueTurn={onContinueTurn}
        sentQueued={typeof toolInput?.sentQueued === "number" ? toolInput.sentQueued : undefined}
      />;
    }
    return (
      <div className="flex w-full min-w-0 items-center justify-center gap-1.5 mb-2" data-repeat-count={message.repeatCount && message.repeatCount > 1 ? message.repeatCount : undefined}>
        <BoundedNoticeText
          text={message.content}
          className="max-w-full items-center text-[10px]"
          summaryClassName="px-2.5 py-0.5 rounded-full"
          summaryStyle={{
            color: "var(--ct-muted-fg)",
            background: "var(--ct-surface)",
          }}
        />
        {message.repeatCount && message.repeatCount > 1 && (
          <span className="ct-turn-stop__count" data-testid="chat-turn-stop-count" aria-label={tp("Occurred {count} time", "Occurred {count} times", message.repeatCount)}>×{message.repeatCount}</span>
        )}
      </div>
    );
  }

  return null;
});

export const MessageBubble = React.memo(function MessageBubble(props: MessageBubbleProps) {
  const dsScope = useContext(DsRenderContext);
  const rowKey = `${dsScope.authority}:${props.message.sourceSessionId ?? ""}:${props.message.sourceMessageId ?? props.message.id}:${props.message.contextEpoch ?? 0}`;
  const time = messageRowTime(props.message, props.item, props.origin);
  const message = useMemo(() => {
    const answer = props.message.type === "user" ? sentAnswerText(props.message.content) : undefined;
    return answer ? { ...props.message, content: answer, segments: undefined } : props.message;
  }, [props.message]);
  const content = (
    <ChatRowUiScopeProvider rowKey={rowKey}>
      <MessageBubbleContent {...props} message={message} />
    </ChatRowUiScopeProvider>
  );
  if (!isRenderableMessage(props.message)) return null;
  if (props.origin?.kind === "system" && props.origin.context === "checklist") return null;
  return (
    <MessageTimeFrame timestamp={props.showTimestamp === false || !time ? undefined : String(time.timestamp)} side="left">
      {content}
    </MessageTimeFrame>
  );
});


/** Why a turn stopped: a calm callout with a plain title, what to do next, Continue when it can, and the raw
 *  runtime reason folded under Details. Shared by stop-reason rows and older plugins' bare "Error: …" prose. */
export function TurnStopNotice({ reason, structuredReason, content, repeatCount, toneOverride, onContinueTurn, sentQueued = 0 }: {
  reason?: string;
  structuredReason?: string;
  content?: string;
  repeatCount?: number;
  toneOverride?: "warning" | "error";
  onContinueTurn?: () => void;
  /** Queued messages the Stop let through to the agent: the press moved on to them rather than only stopping. */
  sentQueued?: number;
}) {
  if (isOwnerTurnStop(content, reason)) {
    // The person pressed Stop: their own action, so a quiet note on their side of the chat, not a warning.
    return <div role="status" data-testid="chat-turn-stop-reason" data-stop-reason={reason ?? "owner"} data-tone="owner"
      data-sent-queued={sentQueued || undefined} className="ct-turn-stop-owner">
      {sentQueued > 0
        ? <StepForward size={11} strokeWidth={2} aria-hidden="true" />
        : <Square size={8} fill="currentColor" strokeWidth={0} aria-hidden="true" />}
      <span>{sentQueued > 0
        ? (sentQueued === 1
          ? t("Stopped by you, sent the queued message")
          : tp("Stopped by you, sent {count} queued message", "Stopped by you, sent {count} queued messages", sentQueued))
        : t("Stopped by you")}</span>
    </div>;
  }
  const copy = describeTurnStop(content, reason, structuredReason);
  const count = repeatCount && repeatCount > 1 ? repeatCount : undefined;
  const tone = toneOverride ?? (reason === "refusal" || reason === "provider_refused" || reason === "error" || reason === "failed" ? "error" : "warning");
  return (
    <div role="status" data-testid="chat-turn-stop-reason" data-stop-reason={reason ?? "unknown"} data-tone={tone} data-repeat-count={count} className="ct-turn-stop">
      <span className="ct-turn-stop__mark" aria-hidden="true"><CircleAlert size={14} strokeWidth={2} /></span>
      <div className="ct-turn-stop__body">
        <div className="ct-turn-stop__header">
          <div className="ct-turn-stop__title">{copy.title}</div>
          {count && <span className="ct-turn-stop__count" data-testid="chat-turn-stop-count" aria-label={tp("Occurred {count} time", "Occurred {count} times", count)}>×{count}</span>}
        </div>
        {copy.hint && <div className="ct-turn-stop__hint">{copy.hint}</div>}
        {copy.detail && <details className="ct-turn-stop__details"><summary>Details</summary><code>{copy.detail}</code></details>}
      </div>
      {copy.continuable && onContinueTurn && (
        <button type="button" className="ct-btn ct-btn-outline ct-btn-compact ct-turn-stop__action" onClick={onContinueTurn}>Continue</button>
      )}
    </div>
  );
}
