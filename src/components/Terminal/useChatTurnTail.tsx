import { createContext, memo, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import type { AgentRuntimeState } from "../../lib/agentRuntimeState";
import type { TabActivity } from "../../lib/tabActivity";
import { deliveryState, type DeliverySend, type HostSendLedger } from "./chatDeliveryModel";
import { queuedRowIds } from "./ChatQueue";
import {
  projectChatTurnTail,
  stabilizeChatTurnTail,
  type ChatTurnTailCalmState,
  type ChatTurnTailCandidate,
  type ChatTurnTailRow,
  type ChatTurnTailView,
} from "./chatTurnTailModel";
import { ComposerBackgroundWorkProvider, useComposerBackgroundWorkStatus } from "./ComposerBackgroundWorkContext";

const ChatTurnTailContext = createContext<ChatTurnTailView | null>(null);

function sameView(left: ChatTurnTailView | null, right: ChatTurnTailView | null): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return left.kind === right.kind
    && left.text === right.text
    && left.fullText === right.fullText
    && left.shimmer === right.shimmer
    && left.tone === right.tone
    && left.startedAtMs === right.startedAtMs
    && left.revealMessageId === right.revealMessageId
    && left.srText === right.srText;
}

export interface ChatTurnTailProviderProps {
  tabId: string;
  sessionKey: string;
  active?: boolean;
  activity: TabActivity;
  surfaceReady: boolean;
  deliverySends: readonly DeliverySend[];
  claimedSendIds: readonly string[];
  hostStatuses?: HostSendLedger;
  rows: readonly ChatTurnTailRow[];
  allMessages: readonly NormalizedChatMessage[];
  streamingId: string | null;
  runtimeState: AgentRuntimeState | null;
  children: ReactNode;
}

/** Stabilizes a projected candidate, resetting calm holds when a hidden tab becomes active again. */
export function useStabilizedChatTurnTail(
  candidate: ChatTurnTailCandidate | null,
  active: boolean,
): ChatTurnTailView | null {
  const [, setTick] = useState(0);
  const calmRef = useRef<ChatTurnTailCalmState | null>(null);
  const stableViewRef = useRef<ChatTurnTailView | null>(null);
  const wasActiveRef = useRef(active);

  if (!wasActiveRef.current && active) {
    calmRef.current = null;
  }
  wasActiveRef.current = active;

  const nowMs = Date.now();
  const settled = stabilizeChatTurnTail(calmRef.current, candidate, nowMs);
  calmRef.current = settled.state;
  if (!sameView(stableViewRef.current, settled.shown)) {
    stableViewRef.current = settled.shown;
  }
  const view = stableViewRef.current;

  useEffect(() => {
    if (!active || !Number.isFinite(settled.nextChangeAt)) return;
    const delay = Math.max(0, settled.nextChangeAt - Date.now()) + 1;
    const timer = window.setTimeout(() => setTick((count) => count + 1), delay);
    return () => window.clearTimeout(timer);
  }, [active, settled.nextChangeAt, candidate]);

  return view;
}

const ChatTurnTailInner = memo(function ChatTurnTailInner({
  sessionKey,
  active = true,
  activity,
  surfaceReady,
  deliverySends,
  claimedSendIds,
  hostStatuses,
  rows,
  allMessages,
  streamingId,
  runtimeState,
  children,
}: Omit<ChatTurnTailProviderProps, "tabId">) {
  const { items: backgroundWorkItems } = useComposerBackgroundWorkStatus();

  const sendingTurnStart = useMemo(
    () => deliverySends.some((send) => {
      if (send.dismissed || send.restored || send.status?.system_send) return false;
      const state = deliveryState(send);
      return state === "sending"
        || (state === "written" && !send.status?.matched_row)
        || (state === "queued"
          && send.status?.pending_reason !== "active_turn_hold"
          && send.status?.pending_reason !== "stopped_by_person" && send.status?.pending_reason !== "stopped_by_agent");
    }),
    [deliverySends],
  );

  const queuedSet = useMemo(() => {
    const ids = queuedRowIds(rows, deliverySends, claimedSendIds, hostStatuses);
    return ids.length > 0 ? new Set(ids) : undefined;
  }, [rows, deliverySends, claimedSendIds, hostStatuses]);

  const candidate = useMemo(
    () => projectChatTurnTail({
      activity,
      surfaceReady,
      sendingTurnStart,
      rows,
      allMessages,
      streamingId,
      runtimeState,
      backgroundWorkItems,
      queuedRowIds: queuedSet,
      sessionKey,
    }),
    [activity, surfaceReady, sendingTurnStart, rows, allMessages, streamingId, runtimeState, backgroundWorkItems, queuedSet, sessionKey],
  );

  const view = useStabilizedChatTurnTail(candidate, active);
  return <ChatTurnTailContext.Provider value={view}>{children}</ChatTurnTailContext.Provider>;
});

/** Direct view provider for isolated transcript harnesses without a full Mux store. */
export function ChatTurnTailViewProvider({ view, children }: { view: ChatTurnTailView | null; children: ReactNode }) {
  return <ChatTurnTailContext.Provider value={view}>{children}</ChatTurnTailContext.Provider>;
}

/**
 * Provides both ComposerBackgroundWorkProvider and the stabilized live turn tail view
 * so timers and background-work ticks never re-render TabSessionChat or MountedChatRows.
 */
export const ChatTurnTailProvider = memo(function ChatTurnTailProvider({
  tabId,
  allMessages,
  children,
  ...rest
}: ChatTurnTailProviderProps) {
  return (
    <ComposerBackgroundWorkProvider tabId={tabId} messages={allMessages}>
      <ChatTurnTailInner allMessages={allMessages} {...rest}>{children}</ChatTurnTailInner>
    </ComposerBackgroundWorkProvider>
  );
});

export function useChatTurnTailView(): ChatTurnTailView | null {
  return useContext(ChatTurnTailContext);
}
