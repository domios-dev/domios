import { memo, useCallback, useMemo, useRef, useState } from "react";
import type { Notification } from "../../lib/types";
import type { TabActivity } from "../../lib/tabActivity";
import type { ChatAnchorIdentity } from "./chatAnchorModel";
import type { EnrichedChatEntry } from "./chatEnrichment";
import { deliveryPresentation, deliverySendForRow, queuedBehindTurn, type DeliverySend, type HostSendLedger } from "./chatDeliveryModel";
import { ChatTranscriptRow, type ChatTranscriptRowContext, type OriginRowProps, type OutboundReportEntry } from "./ChatTranscriptRow";
import { HoldWhileHidden } from "./HoldWhileHidden";
import { queuedRowIds, useSettledQueue, type ChatQueueHead } from "./ChatQueue";
import { queuedReleasedByStop } from "./ownerStopQueue";
import { ChatLiveTail } from "./ChatLiveTail";
import { useUnconfirmedGraceNow } from "./useUnconfirmedGraceNow";
import { toolCommand, type NormalizedChatMessage, type ToolEvent } from "@codeterm/chat-core";
import type { ChatOrigin } from "../../lib/chatPrefixes";

const CODETERM_CMD_RE = /\b(?:codeterm|domios)\b/i;

function toolEventUsesTabName(event: ToolEvent): boolean {
  if (event.kind === "codeterm") return true;
  if (event.kind === "command" && CODETERM_CMD_RE.test(toolCommand(event)?.command || event.detail || event.summary || "")) return true;
  if (event.stream?.members.some(toolEventUsesTabName)) return true;
  if (event.toolRun?.members.some(toolEventUsesTabName)) return true;
  if (event.commandBatch?.some(toolEventUsesTabName)) return true;
  if (event.agents?.agents.some((agent) => agent.actions?.some((action) => action.kind === "codeterm"))) return true;
  return false;
}

function rowUsesTabName(entry: EnrichedChatEntry, origin?: ChatOrigin): boolean {
  if ((origin ?? entry.origin)?.kind === "tab") return true;
  return entry.item.kind === "tool" && toolEventUsesTabName(entry.item.event);
}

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
  rows: readonly EnrichedChatEntry[];
  start: number;
  end: number;
  identities: readonly ChatAnchorIdentity[];
  liveToolId: string | null;
  liveActivityLabel?: string;
  /** A running call the agent already wrote below; echoed at the tail, ahead of any queued messages. */
  buriedTool?: NormalizedChatMessage;
  daySeparators: ReadonlyMap<number, string>;
  originPropsById: ReadonlyMap<string, OriginRowProps>;
  reportRowsByRow: ReadonlyMap<number, readonly OutboundReportEntry[]>;
  reportAfterIndex: ReadonlyMap<number, readonly number[]>;
  outboundReports: readonly OutboundReportEntry[];
  askAfterIndex: ReadonlyMap<number, readonly number[]>;
  asks: readonly Notification[];
  deliverySends: readonly DeliverySend[];
  claimedSendIds: readonly string[];
  hostStatuses?: HostSendLedger;
  tabCommunicationNames?: ReadonlyMap<string, string>;
  agentActivityKind: TabActivity["kind"];
  openingLargeChat?: boolean;
  runtimeStoppedQuietly?: boolean;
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
}

/** Memoized mounted-window slice: range shifts re-render only entering/leaving rows because each row keeps its key and stable props. */
export const MountedChatRows = memo(function MountedChatRows({
  visible,
  rows,
  start,
  end,
  identities,
  liveToolId,
  liveActivityLabel,
  buriedTool,
  daySeparators,
  originPropsById,
  reportRowsByRow,
  reportAfterIndex,
  outboundReports,
  askAfterIndex,
  asks,
  deliverySends,
  claimedSendIds,
  hostStatuses,
  tabCommunicationNames,
  agentActivityKind,
  openingLargeChat = false,
  runtimeStoppedQuietly = false,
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
}: MountedChatRowsProps) {
  const deliveryNowMs = useUnconfirmedGraceNow(deliverySends);
  const waiting = useMemo(() => queuedRowIds(rows, deliverySends, claimedSendIds, hostStatuses), [rows, deliverySends, claimedSendIds, hostStatuses]);
  const queue = useSettledQueue(waiting);
  // A Stop that let queued messages through says so on its note; the entry changes only for those stop rows.
  const stopEntries = useMemo(() => {
    const entries = new Map<string, (typeof rows)[number]>();
    for (const [id, sentQueued] of queuedReleasedByStop(rows, deliverySends)) {
      const entry = rows.find((row) => row.msg.id === id);
      const input = entry?.msg.toolInput && typeof entry.msg.toolInput === "object" ? entry.msg.toolInput : {};
      if (entry) entries.set(id, { ...entry, msg: { ...entry.msg, toolInput: { ...input, sentQueued } } });
    }
    return entries;
  }, [rows, deliverySends]);
  const [queueOpen, setQueueOpen] = useState(false);
  const toggleQueue = useCallback(() => setQueueOpen((open) => !open), []);
  const queueHead = useMemo<ChatQueueHead | undefined>(
    () => (queue.length ? { count: queue.length, open: queueOpen, onToggle: toggleQueue } : undefined),
    [queue.length, queueOpen, toggleQueue],
  );
  // Messages already queued when the transcript opened just sit there; only ones that join later drop in.
  const knownQueued = useRef<Set<string> | null>(null);
  if (knownQueued.current === null) knownQueued.current = new Set(queue);
  const freshQueued = useMemo(() => {
    const known = knownQueued.current!;
    const fresh = new Set(queue.filter((id) => !known.has(id)));
    for (const id of queue) known.add(id);
    return fresh;
  }, [queue]);
  return (
    <HoldWhileHidden visible={visible}>
      {rows.slice(start, end).flatMap((entry, mountedIndex) => {
        const { msg } = entry;
        const messageIndex = start + mountedIndex;
        const following = reportAfterIndex.get(messageIndex) ?? NO_RAIL_INDICES;
        const followingAsks = askAfterIndex.get(messageIndex) ?? NO_RAIL_INDICES;
        const nextId = rows[messageIndex + 1]?.msg.id;
        const reports = rowReports(reportRowsByRow.get(messageIndex), following, outboundReports);
        const deliverySend = deliverySendForRow(deliverySends, msg);
        const originProps = originPropsById.get(msg.id);
        const rowTabNames = tabCommunicationNames && rowUsesTabName(entry, originProps?.origin) ? tabCommunicationNames : undefined;
        const row = (
          <ChatTranscriptRow
            key={msg.id}
            entry={stopEntries.get(msg.id) ?? entry}
            liveActivityLabel={msg.id === liveToolId ? liveActivityLabel : undefined}
            daySeparator={daySeparators.get(messageIndex)}
            originProps={originProps}
            tabNames={rowTabNames}
            reports={reports}
            asks={followingAsks.length ? followingAsks.map((index) => asks[index]).filter(Boolean) : NO_ASKS}
            deliverySend={deliverySend}
            deliveryView={deliverySend ? deliveryPresentation(deliverySend,
              Boolean(deliverySend.status && claimedSendIds.includes(deliverySend.status.send_id)), deliveryNowMs) : undefined}
            deliveryBehindTurn={deliverySend ? queuedBehindTurn(deliverySend, agentActivityKind) : undefined}
            waitsForLargeChat={openingLargeChat && waiting[0] === msg.id}
            waitsForStoppedAgent={runtimeStoppedQuietly && waiting[0] === msg.id}
            queueHead={queue[0] === msg.id ? queueHead : undefined}
            queueTail={(queueOpen ? queue[queue.length - 1] : queue[0]) === msg.id ? queueHead : undefined}
            queueFolded={!queueOpen && queue[0] !== msg.id && queue.includes(msg.id)}
            queueFresh={freshQueued.has(msg.id)}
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
        return buriedTool && queue[0] === msg.id ? [<ChatLiveTail key="chat-live-tail" message={buriedTool} />, row] : [row];
      })}
      {buriedTool && !queue.length && end === rows.length && <ChatLiveTail key="chat-live-tail" message={buriedTool} />}
    </HoldWhileHidden>
  );
});
