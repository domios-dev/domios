import { placeChatRails } from "./chatBodyVisibility";
import { chatEntryTimeMs, normalizeEpochMs } from "./outboundReportPlacement";
import { memo, useCallback, useMemo, type ReactNode } from "react";
import { guideQuestionLabel, t } from "@codeterm/chat-core";
import type { InteractiveAnswerHandler, OutboundReportDescriptor } from "@codeterm/chat-ui";
import { ChatDaySeparator, ChatHighlightRow, MessageBubble, MessageTimeFrame, OutboundReportCard, messageRowTime, CommunicationRow, CommunicationGroupName, communicationPreview } from "@codeterm/chat-ui";
import type { Notification } from "../../lib/types";
import type { ChatOrigin } from "../../lib/chatPrefixes";
import { ChatAskCard } from "../Notifications/ChatAskCard";
import { NestedChatRows, ChatWindowRow } from "./ChatWindowRow";
import { AccountContinuationNoticeCard } from "./AccountContinuationNoticeCard";
import { DeniedActionNotice, deniedAction } from "./DeniedActionNotice";
import { ChatMessageRow, type MessageRowHandlers } from "./ChatMessageRow";
import { OutboundReportGroups } from "./OutboundReportGroups";
import { ChatDeliveryState, UnreadMessageNotice } from "./ChatDeliveryState";
import { DroppedUploadNotice } from "./DroppedUploadNotice";
import { ChatQueueDivider, ChatQueueMore, type ChatQueueHead } from "./ChatQueue";
import { VoiceTranscriptionProgress } from "./voice/VoiceTranscriptionProgress";
import { isTranscriptionFailure, TranscriberSetupAction } from "./voice/TranscriberSetupAction";
import { isRemoteMessageAttachmentRefusal } from "../../lib/remoteChatState";
import { STOPPED_BY_PERSON, canRetryChatSend, canDeleteChatSend, canEditChatSend, deliveryError, resendsWithCli, type DeliverySend, type DeliveryState } from "./chatDeliveryModel";
import { ZERO_WRITE_REFUSAL_CODE } from "./chatZeroWriteRefusal";
import { editChatDelivery } from "./chatDeliveryComposer";
import { messageForkCursor, messageTurnId, type ForkCursorMode } from "./messageForkModel";
import type { EnrichedChatEntry } from "./chatEnrichment";

type MessageBubbleProps = React.ComponentProps<typeof MessageBubble>;

export interface OutboundReportEntry {
  targetTabId: string;
  at: number | null;
  descriptor: OutboundReportDescriptor;
  position?: { source_session_id: string; message_id: string } | null;
}

export interface OriginRowProps {
  origin?: ChatOrigin;
  onOriginClick?: () => void;
  originAvatar?: ReactNode;
}

/** Services every transcript row shares; its identity changes only when one of them does. */
export interface ChatTranscriptRowContext {
  tabId: string;
  promptAnswers: boolean;
  uiFontScale?: number;
  answeredInteractiveIds: Set<string>;
  handlers: MessageRowHandlers;
  onContentLayout: MessageBubbleProps["onContentLayout"];
  resolveTabName: MessageBubbleProps["resolveTabName"];
  resolvePeerName: MessageBubbleProps["resolvePeerName"];
  onOpenPlan: MessageBubbleProps["onOpenPlan"];
  resolvePlanRef: MessageBubbleProps["resolvePlanRef"];
  onAnswerInteractive?: InteractiveAnswerHandler;
  onRerunShellCommand: MessageBubbleProps["onRerunShellCommand"];
  onStopReminder: MessageBubbleProps["onStopReminder"];
  onOpenJobs: MessageBubbleProps["onOpenJobs"];
  onJumpToShellCommand?: MessageBubbleProps["onJumpToShellCommand"];
  onFocusTab: (tabRef: string) => void;
  onJumpToMessage: MessageBubbleProps["onJumpToMessage"];
  onRevealNeighborMessage?: MessageBubbleProps["onRevealNeighborMessage"];
  onAnswerAsk: (id: string, label: string) => void;
  deleteSend: (sendId: string) => void;
  retrySend: (sendId: string) => void;
  forkFrom: (turnId: string) => void;
  revertTo: (turnId: string) => void;
  forkMode?: ForkCursorMode;
  expectedSessionId?: string | null;
  agentName?: string;
  onContinueTurn?: () => void;
  onSendText?: (text: string) => void;
  onRunCommand?: (command: string) => void;
}

export interface ChatTranscriptRowProps {
  entry: EnrichedChatEntry;
  groupDeliveryBlocked?: boolean;
  groupRevealedIds?: ReadonlySet<string>;
  groupCursorId?: string | null;
  daySeparator?: string;
  originProps?: OriginRowProps;
  reports: readonly OutboundReportEntry[];
  asks: readonly Notification[];
  liveActivityLabel?: string;
  deliverySend?: DeliverySend;
  deliveryView?: DeliveryState;
  deliveryBehindTurn?: boolean;
  /** The first message waiting while the agent loads a very large chat. */
  waitsForLargeChat?: boolean;
  /** The first message waiting while the agent is quietly stopped by the person. */
  waitsForStoppedAgent?: boolean;
  /** Set on the next message waiting for the agent: draws the queue line over it and the fold under it. */
  queueHead?: ChatQueueHead;
  /** Set on the queue's last visible message: the head while folded, the newest while open. Renders the fold link under it. */
  queueTail?: ChatQueueHead;
  /** A later queued message folded under the head's "N more queued". */
  queueFolded?: boolean;
  /** Joined the queue while the transcript was open, so it drops in instead of just appearing. */
  queueFresh?: boolean;
  /** Waiting, but only for a moment so far: drawn as an ordinary message until it has really queued. */
  queuePending?: boolean;
  sourceOrdinal?: number;
  selected: boolean;
  joinNext: boolean;
  selecting: boolean;
  cursor: boolean;
  streaming: boolean;
  latestFailedToolCall: boolean;
  canContinueTurn?: boolean;
  forkable: boolean;
  revertible: boolean;
  ariaLabel?: string;
  context: ChatTranscriptRowContext;
}

export function OutboundReportRow({ entry, context }: { entry: OutboundReportEntry; context: ChatTranscriptRowContext }) {
  return (
    <div
      data-testid="chat-outbound-report-row"
      data-report-id={entry.descriptor.reportId}
      role="article"
      aria-label={t("Report to {recipient}", { recipient: entry.descriptor.recipient })}
    >
      <MessageTimeFrame timestamp={entry.at == null ? undefined : String(entry.at)} side="left">
        <OutboundReportCard
          report={entry.descriptor}
          timestamp={entry.at == null ? undefined : String(entry.at)}
          onFocusTab={entry.targetTabId ? () => context.onFocusTab(entry.targetTabId) : undefined}
          fontScale={context.uiFontScale}
          onOpenPlan={context.onOpenPlan}
          resolvePlanRef={context.resolvePlanRef}
        />
      </MessageTimeFrame>
    </div>
  );
}

export function AskRow({ ask, context }: { ask: Notification; context: ChatTranscriptRowContext }) {
  return (
    <MessageTimeFrame timestamp={String(ask.timestamp)} side="left">
      <ChatAskCard
        notification={ask}
        onAnswer={context.onAnswerAsk}
        resolveTabName={context.resolveTabName}
        fontScale={context.uiFontScale}
      />
    </MessageTimeFrame>
  );
}

function sameItems<T>(left: readonly T[], right: readonly T[]): boolean {
  return left === right || (left.length === right.length && left.every((item, index) => item === right[index]));
}

/** Rails are rebuilt for every transcript change, so they compare by their entries rather than by array identity. */
function sameRowProps(left: ChatTranscriptRowProps, right: ChatTranscriptRowProps): boolean {
  for (const key of Object.keys(right) as Array<keyof ChatTranscriptRowProps>) {
    if (key === "reports" || key === "asks") continue;
    if (left[key] !== right[key]) return false;
  }
  return sameItems(left.reports, right.reports) && sameItems(left.asks, right.asks);
}

/** One transcript row; it renders again only when its own message, rails, delivery or selection change. */
export const ChatTranscriptRow = memo(function ChatTranscriptRowView({ entry, groupDeliveryBlocked, groupRevealedIds, groupCursorId, daySeparator, originProps, reports, asks, liveActivityLabel,
  deliverySend, deliveryView, deliveryBehindTurn, waitsForLargeChat, waitsForStoppedAgent, queueHead, queueTail, queueFolded, queueFresh, queuePending, sourceOrdinal, selected, joinNext, selecting, cursor, streaming, latestFailedToolCall,
  canContinueTurn, forkable, revertible, ariaLabel, context }: ChatTranscriptRowProps): ReactNode {
  const { msg, item, origin } = entry;
  const guideQuestion = msg.type === "user" && !origin && !originProps?.origin && !msg.inboundKind && !msg.attachments?.length
    ? guideQuestionLabel(msg.content) : null;
  const pendingDelivery = deliverySend && deliveryView && deliveryView !== "delivered";
  const remoteFailure = deliverySend?.remoteFailure && !isRemoteMessageAttachmentRefusal(deliverySend.remoteFailure)
    ? deliverySend.remoteFailure : undefined;
  const error = deliverySend
    ? (remoteFailure
      ? (deliveryView === "failed" ? (deliverySend.status?.error || deliverySend.requestError || ZERO_WRITE_REFUSAL_CODE)
        : deliveryView === "uncertain" ? "remote_send_unconfirmed" : null)
      : deliveryError(deliverySend))
    : null;
  const transcriptionFailed = deliveryView === "failed" && Boolean(deliverySend?.draft?.recordedVoiceAttachments.length) && isTranscriptionFailure(error);
  // Stable handlers keep the memoized message row and its menu consumers still when this row renders again.
  const { retrySend, deleteSend, forkFrom, revertTo, tabId } = context;
  const sendId = deliverySend?.id;
  const retry = useCallback(() => { if (sendId) retrySend(sendId); }, [retrySend, sendId]);
  const remove = useCallback(() => { if (sendId) deleteSend(sendId); }, [deleteSend, sendId]);
  const edit = useCallback(() => { if (deliverySend) editChatDelivery(tabId, deliverySend); }, [deliverySend, tabId]);
  const onRetry = deliverySend && canRetryChatSend(deliverySend) ? retry : undefined;
  const onRemove = !transcriptionFailed && deliverySend && canDeleteChatSend(deliverySend) ? remove : undefined;
  const onEdit = deliverySend && canEditChatSend(deliverySend) ? edit : undefined;
  const resendWithCli = Boolean(deliverySend && resendsWithCli(deliverySend));
  const message = useMemo(() => context.promptAnswers ? msg : { ...msg, interactive: [] }, [msg, context.promptAnswers]);
  const turnId = messageTurnId(msg);
  const forkCursor = messageForkCursor(msg, context.forkMode ?? "turn", context.expectedSessionId);
  const canForkRow = !streaming && forkable && Boolean(forkCursor);
  const fork = useCallback(() => { if (canForkRow && forkCursor) forkFrom(forkCursor); }, [canForkRow, forkFrom, forkCursor]);
  const revert = useCallback(() => { if (turnId) revertTo(turnId); }, [revertTo, turnId]);
  if (entry.communicationGroup) {
    const members = entry.communicationGroup;
    const names = members.map(member => ({ label: member.origin?.kind === "tab" ? member.origin.title : member.msg.fromLabel ?? member.msg.routing?.label ?? t("Agents"), tabRef: member.origin?.kind === "tab" && !member.origin.mesh ? member.origin.tabIdShort : undefined }));
    const forced = groupDeliveryBlocked || reports.length > 0 || asks.length > 0 || members.some((member) => groupRevealedIds?.has(member.msg.id) || member.msg.id === groupCursorId);
    const sourceMessageIds = members.map(({ msg }) => msg.sourceMessageId ?? msg.id);
    const rails = placeChatRails({ visible: true, hiddenBefore: false, hiddenAfter: false, messages: [...members], messageTimeMs: chatEntryTimeMs,
      reportTimes: reports.map(report => report.at), reportPositions: { sourceMessageIds, messageId: ({ msg }) => msg.sourceMessageId ?? msg.id, reportMessageIds: reports.map(report => report.position?.message_id ?? null) },
      askTimes: asks.map(ask => normalizeEpochMs(ask.timestamp)), askPositions: { sourceMessageIds, messageId: ({ msg }) => msg.sourceMessageId ?? msg.id, reportMessageIds: asks.map(ask => ask.chat_message_id ?? null) },
    });
    const rows = <NestedChatRows.Provider value={true}>
      {(rails.reports.afterIndex.get(-1) ?? []).map(index => <OutboundReportRow key={reports[index]!.descriptor.reportId} entry={reports[index]!} context={context} />)}
      {(rails.asks.afterIndex.get(-1) ?? []).map(index => <AskRow key={asks[index]!.id} ask={asks[index]!} context={context} />)}{members.map((member, index) => <ChatTranscriptRow
      key={member.msg.id} entry={member} reports={[...(rails.reports.afterIndex.get(index) ?? []), ...(index === members.length - 1 ? rails.reports.trailing : [])].map(reportIndex => reports[reportIndex]!)} asks={[...(rails.asks.afterIndex.get(index) ?? []), ...(index === members.length - 1 ? rails.asks.trailing : [])].map(askIndex => asks[askIndex]!)}
      selected={Boolean(groupRevealedIds?.has(member.msg.id))} joinNext={false} selecting={selecting} cursor={member.msg.id === groupCursorId} streaming={false} latestFailedToolCall={false}
      forkable={false} revertible={false} context={context} originProps={member.origin?.kind === "tab" ? { origin: member.origin, onOriginClick: () => { const memberOrigin = member.origin; if (memberOrigin?.kind === "tab") context.onFocusTab(memberOrigin.tabIdShort); } } : undefined}
    />)}</NestedChatRows.Provider>;
    return <ChatWindowRow message={msg}><ChatDaySeparator label={daySeparator} />{forced ? rows : <CommunicationRow
      name={<CommunicationGroupName names={names} count={members.length} />}
      label={t("Agent exchange")}
      preview={communicationPreview(members[members.length - 1]!.msg.content, t("Message"))}
      expanded={false} onToggle={() => {}} keepMounted
    >{rows}</CommunicationRow>}</ChatWindowRow>;
  }
  if(msg.systemSubtype==="account_transition")return <ChatWindowRow message={msg}><ChatDaySeparator label={daySeparator}/><AccountContinuationNoticeCard message={msg}/></ChatWindowRow>;
  const denied = deniedAction(msg);
  if (denied) return <ChatWindowRow message={msg}><ChatDaySeparator label={daySeparator} /><DeniedActionNotice message={msg} denied={denied} tabId={tabId} canApprove={context.promptAnswers && Boolean(context.onAnswerInteractive)} onSendText={context.onSendText} /></ChatWindowRow>;
  if (msg.systemSubtype === "model_unavailable") {
    const refusal = msg.toolInput as { model?: unknown } | undefined;
    const model = typeof refusal?.model === "string" ? refusal.model : undefined;
    return <ChatWindowRow message={msg}><ChatDaySeparator label={daySeparator} /><p className="my-1 text-center text-xs text-[var(--ct-muted-fg)]">{model ? t("{model} was unavailable for this account.", { model }) : t("The model was unavailable for this account.")}</p></ChatWindowRow>;
  }
  if (queueFolded) return <ChatWindowRow message={msg}><div hidden data-testid="chat-queue-folded" /></ChatWindowRow>;
  const queued = deliveryView === "queued" && !queuePending;
  const waitingNotice = waitsForLargeChat
    ? <p role="status" className="text-xs text-[var(--ct-muted-fg)]">Opening a large chat, this can take a few minutes</p>
    : (waitsForStoppedAgent || (deliveryView === "queued" && deliverySend?.status?.pending_reason === STOPPED_BY_PERSON))
      ? <p role="status" className="text-xs text-[var(--ct-muted-fg)]">Waiting. Send a message or press Restart to start the agent.</p>
      : undefined;
  return (
    <ChatWindowRow message={msg} liveActivityLabel={liveActivityLabel}>
      <ChatDaySeparator label={daySeparator} />
      {queueHead && <ChatQueueDivider count={queueHead.count} />}
      <div className={queued ? "ct-chat-queued" : undefined} data-fresh={queued && queueFresh ? "" : undefined}>
      <ChatHighlightRow id={msg.id}>
        <ChatMessageRow
          msg={msg}
          timestamp={messageRowTime(msg, item, origin)?.timestamp}
          deliveryState={deliveryView}
          sourceOrdinal={sourceOrdinal}
          ariaLabel={guideQuestion ? t("Question from the Guide. {guideQuestion}", { guideQuestion }) : ariaLabel}
          onDelete={onRemove}
          onForkFromHere={canForkRow ? fork : undefined}
          onRevertToHere={turnId && revertible ? revert : undefined}
          selected={selected}
          joinNext={joinNext}
          selecting={selecting}
          cursor={cursor}
          handlers={context.handlers}
        >
          <MessageBubble
            message={message}
            onContentLayout={context.onContentLayout}
            streaming={streaming}
            queued={deliveryView === "queued"}
            userProgress={deliveryView === "sending" && deliverySend?.draft?.voiceTranscribing
              ? <VoiceTranscriptionProgress /> : undefined}
            userFooter={deliverySend ? <>
              {pendingDelivery && <ChatDeliveryState state={deliveryView} error={error} pendingReason={deliverySend.status?.pending_reason} systemSend={Boolean(deliverySend.status?.system_send)} queuedBehindTurn={deliveryBehindTurn} onRetry={onRetry} onRemove={onRemove} onEdit={onEdit} resendWithCli={resendWithCli} agentName={context.agentName} />}
              <div className="mt-1.5 min-w-0 break-words empty:hidden">
              {waitingNotice}
              <UnreadMessageNotice state={deliveryView} error={error} onResend={onRetry} onRetry={remoteFailure ? onRetry : undefined} onEdit={onEdit} quietFailure={transcriptionFailed} agentName={context.agentName} />
              {transcriptionFailed && <TranscriberSetupAction reason={error!} />}
              <DroppedUploadNotice tabId={context.tabId} id={deliverySend.id} names={deliverySend.droppedUploads} />
              </div>
            </> : undefined}
            noticeStatus={pendingDelivery ? <>
              <ChatDeliveryState inline state={deliveryView} error={error} pendingReason={deliverySend?.status?.pending_reason} systemSend={Boolean(deliverySend?.status?.system_send)} queuedBehindTurn={deliveryBehindTurn} onRetry={onRetry} onRemove={onRemove} onEdit={onEdit} resendWithCli={resendWithCli} agentName={context.agentName} />
              {transcriptionFailed && <TranscriberSetupAction reason={error!} />}
            </> : transcriptionFailed ? <TranscriberSetupAction reason={error!} /> : undefined}
            noticeFooter={waitingNotice}
            item={item.kind === "tool" ? item : undefined}
            isLatestFailedToolCall={latestFailedToolCall}
            origin={originProps?.origin ?? origin}
            resolveTabName={context.resolveTabName}
            resolvePeerName={context.resolvePeerName}
            onOpenPlan={context.onOpenPlan}
            resolvePlanRef={context.resolvePlanRef}
            fontScale={context.uiFontScale}
            onAnswerInteractive={context.promptAnswers ? context.onAnswerInteractive : undefined}
            answeredInteractiveIds={context.answeredInteractiveIds}
            onRerunShellCommand={context.onRerunShellCommand}
            onStopReminder={context.onStopReminder}
            onOpenJobs={context.onOpenJobs}
            onJumpToShellCommand={context.onJumpToShellCommand}
            originAvatar={originProps?.originAvatar}
            onOriginClick={originProps?.onOriginClick}
            onFocusTab={context.onFocusTab}
            onJumpToMessage={context.onJumpToMessage}
            onRevealNeighborMessage={context.onRevealNeighborMessage}
            onContinueTurn={canContinueTurn ? context.onContinueTurn : undefined}
            onRunCommand={context.onRunCommand}
          />
        </ChatMessageRow>
      </ChatHighlightRow>
      </div>
      {queueTail && <ChatQueueMore hidden={queueTail.count - 1} open={queueTail.open} onToggle={queueTail.onToggle} />}
      <OutboundReportGroups entries={reports} render={(report) => <OutboundReportRow key={report.descriptor.reportId} entry={report} context={context} />} />
      {asks.map((ask) => <AskRow key={ask.id} ask={ask} context={context} />)}
    </ChatWindowRow>
  );
}, sameRowProps);
