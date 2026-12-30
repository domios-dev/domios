import type { MessageSegment } from "./envelope";
import type { MatchedRow } from "./gen/MatchedRow";

export type { SourceRecord as MatchedRowRecord } from "./gen/SourceRecord";
export type { MatchedRow } from "./gen/MatchedRow";

export interface SendEchoBoundary {
  sourceSessionId: string;
  sessionBindingNonce: string | null;
  lastRowId: string | null;
  endOffset?: number;
}

/** The committed source row a send reconciled to, identified by what re-parsing keeps stable. */
export interface SendEcho {
  content: string;
  timestampMs: number | null;
  rowId?: string;
  sourceSessionId?: string;
}

export interface InputPlacement {
  sourceSessionId: string;
  toolFlowId: string;
  inputMidTurn: boolean;
  inputAfterId?: string;
}

/** Proven unread by Stop: queued sends stay after the stopped turn, while turn-starters stay above their own Interrupted divider. */
type AfterTurnPlacement = boolean | "before_interrupt" | "between_interrupts";

/** A send the host accepted; `sentAtMs` bounds matching to its source echo. */
export interface ChatSend {
  runtimeSourceItemId?: string;
  placement?: InputPlacement;
  id: string;
  content: string;
  sentAtMs: number;
  correlationId?: string;
  /** The host ledger's id for this send, which also keys the user row the host writes for it. */
  hostSendId?: string;
  routed?: boolean;
  routedContent?: string;
  echo?: SendEcho;
  matchedRow?: MatchedRow;
  delivered?: boolean;
  currentTurn?: boolean;
  unconfirmed?: boolean;
  uncertain?: boolean;
  echoEligible?: boolean;
  neverWritten?: boolean;
  flowAtMs?: number;
  held?: boolean;
  afterTurn?: AfterTurnPlacement;
  retiredSendIds?: readonly string[];
  hostTimed?: boolean;
  segments?: MessageSegment[];
  echoBoundary?: SendEchoBoundary;
}
