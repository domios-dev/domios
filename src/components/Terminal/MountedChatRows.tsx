import { queueLimitReason } from "./chatPendingPresentation";
import { memo, useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import type { ExpectedChatRecipient, Notification } from "../../lib/types";
import type { TabActivity } from "../../lib/tabActivity";
import type { ChatAnchorIdentity } from "./chatAnchorModel";
import type { EnrichedChatEntry } from "./chatEnrichment";
import { canAutoResend, isRestoredSendAwaitingReconcile, waitsOnHost, deliveryPresentation, deliverySendForRow, queuedBehindTurn, type DeliverySend, type HostSendLedger } from "./chatDeliveryModel";
import { ChatTranscriptRow, type ChatTranscriptRowContext, type OriginRowProps, type OutboundReportEntry } from "./ChatTranscriptRow";
import { HoldWhileHidden } from "./HoldWhileHidden";
import { queuedRowIds, useSettledQueue, type ChatQueueHead } from "./ChatQueue";
import { queuedReleasedByStop } from "./ownerStopQueue";
import { useUnconfirmedGraceNow } from "./useUnconfirmedGraceNow";

const NO_RAIL_INDICES: readonly number[] = [];
const NO_REPORTS: readonly OutboundReportEntry[] = [];
const NO_ASKS: readonly Notification[] = [];

/** A row's own report cards first, then live receipts placed after it. */
function rowReports(
  own: readonly OutboundReportEntry[] | undefined,
  following: readonly number[],
  rail: readonly OutboundReportEntry[],
): readonly OutboundReportEntry[] {
  if (!following.length) return own ?? NO_REPORTS;
  return [...(own ?? []), ...following.map((index) => rail[index]).filter(Boolean)];
}

export interface MountedChatRowsProps {
  visible: boolean;
  epoch?: string | null;
  rows: readonly EnrichedChatEntry[];
  start: number;
  end: number;
  identities: readonly ChatAnchorIdentity[];
  liveToolId: string | null;
  liveActivityLabel?: string;
  daySeparators: ReadonlyMap<number, string>;
  originPropsById: ReadonlyMap<string, OriginRowProps>;
  reportRowsByRow: ReadonlyMap<number, readonly OutboundReportEntry[]>;
  reportAfterIndex: ReadonlyMap<number, readonly number[]>;
  outboundReports: readonly OutboundReportEntry[];
  askAfterIndex: ReadonlyMap<number, readonly number[]>;
  asks: readonly Notification[];
  deliverySends: readonly DeliverySend[];
  reconciled?: boolean;
  claimedSendIds: readonly string[];
  hostStatuses?: HostSendLedger;
  autoResendEnabled?: boolean;
  currentRecipient?: ExpectedChatRecipient;
  lastStopAt?: number;
  agentActivityKind: TabActivity["kind"];
  openingLargeChat?: boolean;
  runtimeStoppedQuietly?: boolean;
  stopContinuationRunning?: boolean;
  agentActive: boolean;
  selected: ReadonlySet<string>;
  selecting: boolean;
  cursor: string | null;
  streamingId: string | null;
  latestFailedToolCallId: string | null;
  latestStopNoticeId: string | null;
  readOnly: boolean;
  forkableMessages: ReadonlySet<string>;
  canRevertTurns: boolean;
  rowContext: ChatTranscriptRowContext;
  queueTray?: ReactNode;
  revealElement?: (element: HTMLElement, alignment: "center") => void;
}

/** Memoized mounted-window slice: range shifts re-render only entering/leaving rows because each row keeps its key and stable props. */
export const MountedChatRows = memo(function MountedChatRows({
  visible,
  epoch = null,
  rows,
  start,
  end,
  identities,
  liveToolId,
  liveActivityLabel,
  daySeparators,
  originPropsById,
  reportRowsByRow,
  reportAfterIndex,
  outboundReports,
  askAfterIndex,
  asks,
  deliverySends,
  reconciled = true,
  claimedSendIds,
  hostStatuses,
  autoResendEnabled = false,
  currentRecipient,
  lastStopAt,
  agentActivityKind,
  openingLargeChat = false,
  runtimeStoppedQuietly = false,
  stopContinuationRunning = false,
  agentActive,
  selected,
  selecting,
  cursor,
  streamingId,
  latestFailedToolCallId,
  latestStopNoticeId,
  readOnly,
  forkableMessages,
  canRevertTurns,
  rowContext,
  queueTray,
}: MountedChatRowsProps) {
  const visibleSends = useMemo(
    () => (reconciled ? deliverySends : deliverySends.filter((send) => !isRestoredSendAwaitingReconcile(send, reconciled))),
    [deliverySends, reconciled],
  );
  const presentation = useRef<{ epoch: string | null; keys: Map<string, string> }>({ epoch, keys: new Map() });
  const rowKeys = useMemo(() => {
    const previous = presentation.current.epoch === epoch ? presentation.current.keys : new Map<string, string>();
    const keys = new Map<string, string>(), parts = new Map<string, number>();
    const result = rows.map(({ msg }) => {
      const source = msg.sourceMessageId ?? msg.id;
      const receipt = deliverySendForRow(visibleSends, msg);
      const key = msg.presentationKey ?? (receipt ? previous.get(receipt.status?.send_id ?? receipt.id) : undefined)
        ?? previous.get(source) ?? (receipt ? JSON.stringify(["receipt", receipt.id]) : JSON.stringify(["host", msg.sourceSessionId ?? epoch, source]));
      const part = parts.get(source) ?? 0;
      parts.set(source, part + 1); keys.set(source, key);
      return JSON.stringify([key, part]);
    });
    presentation.current = { epoch, keys };
    return result;
  }, [rows, visibleSends, epoch]);
  const deliveryNowMs = useUnconfirmedGraceNow(visibleSends);
  const waiting = useMemo(() => queuedRowIds(rows, visibleSends, claimedSendIds, hostStatuses), [rows, visibleSends, claimedSendIds, hostStatuses]);
  const queue = useSettledQueue(waiting);
  let stopReason: string | undefined;
  const pendingReasons: (string | null | undefined)[] = [];
  for (const send of visibleSends) {
    const status = send.status && (hostStatuses?.get(send.status.send_id) ?? send.status);
    if (!send.dismissed && waitsOnHost(send, hostStatuses) && status?.state === "held") {
      pendingReasons.push(status.pending_reason);
      if (!stopReason && (status.pending_reason === "stopped_by_person" || status.pending_reason === "stopped_by_agent")) stopReason = status.pending_reason;
    }
  }
  const limitReason = queueLimitReason(pendingReasons);
  // A Stop that let queued messages through says so on its note; the entry changes only for those stop rows.
  const stopEntries = useMemo(() => {
    const entries = new Map<string, (typeof rows)[number]>();
    for (const [id, sentQueued] of queuedReleasedByStop(rows, visibleSends)) {
      const entry = rows.find((row) => row.msg.id === id);
      const input = entry?.msg.toolInput && typeof entry.msg.toolInput === "object" ? entry.msg.toolInput : {};
      if (entry) entries.set(id, { ...entry, msg: { ...entry.msg, toolInput: { ...input, sentQueued } } });
    }
    return entries;
  }, [rows, visibleSends]);
  const [queueOpen, setQueueOpen] = useState(true);
  const toggleQueue = useCallback(() => setQueueOpen((open) => !open), []);
  const queueHead = useMemo<ChatQueueHead | undefined>(
    () => (queue.length ? { count: queue.length, open: queueOpen, onToggle: toggleQueue, reason: limitReason } : undefined),
    [queue.length, queueOpen, toggleQueue, limitReason],
  );
  return (
    <HoldWhileHidden visible={visible}>
      {rows.slice(start, end).flatMap((entry, mountedIndex) => {
        const { msg } = entry;
        const messageIndex = start + mountedIndex;
        const following = reportAfterIndex.get(messageIndex) ?? NO_RAIL_INDICES;
        const followingAsks = askAfterIndex.get(messageIndex) ?? NO_RAIL_INDICES;
        const nextId = rows[messageIndex + 1]?.msg.id;
        const reports = rowReports(reportRowsByRow.get(messageIndex), following, outboundReports);
        const deliverySend = deliverySendForRow(visibleSends, msg);
        const row = (
          <ChatTranscriptRow
            key={rowKeys[messageIndex]}
            entry={stopEntries.get(msg.id) ?? entry}
            liveActivityLabel={msg.id === liveToolId ? liveActivityLabel : undefined}
            daySeparator={daySeparators.get(messageIndex)}
            originProps={originPropsById.get(msg.id)}
            reports={reports}
            asks={followingAsks.length ? followingAsks.map((index) => asks[index]).filter(Boolean) : NO_ASKS}
            deliverySend={deliverySend}
            deliveryView={deliverySend ? deliveryPresentation(deliverySend,
              Boolean(deliverySend.status && claimedSendIds.includes(deliverySend.status.send_id)),
              deliveryNowMs, autoResendEnabled && canAutoResend(deliverySend, {
                currentRecipient, nowMs: deliveryNowMs, sends: visibleSends, lastStopAt,
              })) : undefined}
            deliveryBehindTurn={deliverySend ? queuedBehindTurn(deliverySend, agentActivityKind) : undefined}
            waitsForLargeChat={openingLargeChat && waiting[0] === msg.id}
            waitsForStoppedAgent={stopReason ? (queue[0] ?? waiting[0]) === msg.id && (stopContinuationRunning && agentActive ? "continuation" : stopReason === "stopped_by_agent" ? "agent" : true) : runtimeStoppedQuietly && waiting[0] === msg.id}
            queueHead={queue[0] === msg.id ? queueHead : undefined}
            queueTray={visible && queue[0] === msg.id ? queueTray : undefined}
            queueFolded={!queueOpen && queue[0] !== msg.id && queue.includes(msg.id)}
            queueFresh={false}
            queuePending={waiting.includes(msg.id) && !queue.includes(msg.id)}
            sourceOrdinal={identities[messageIndex].ordinal}
            selected={selected.has(msg.id)}
            joinNext={nextId !== undefined && reports.length === 0 && selected.has(nextId)}
            selecting={selecting}
            cursor={cursor ? cursor === msg.id : messageIndex === rows.length - 1}
            streaming={msg.id === streamingId}
            latestFailedToolCall={msg.id === latestFailedToolCallId}
            canContinueTurn={!readOnly && !agentActive && msg.id === latestStopNoticeId}
            forkable={forkableMessages.has(msg.id)}
            revertible={canRevertTurns}
            context={rowContext}
          />
        );
        return [row];
      })}
    </HoldWhileHidden>
  );
});
