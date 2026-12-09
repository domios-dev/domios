import { matchesMatchedRow, type MatchedRow, type NormalizedChatMessage } from "@codeterm/chat-core";
import { awaitsTranscriptEcho, type DeliverySend } from "./chatDeliveryModel";
import type { ChatSendStatus } from "./chatSendStatus";

const isUserAuthored = (row: NormalizedChatMessage) => row.type === "user" || row.type === "local_command";

/** A streamed chunk changes a tracked send only by carrying its echo while one still awaits it; the host
 *  announces every other ledger change itself (status, queue and dismissal events). */
export function chunkMayChangeTrackedSend(rows: readonly NormalizedChatMessage[], sends: readonly DeliverySend[]): boolean {
  return rows.some(isUserAuthored) && awaitsTranscriptEcho(sends);
}

/** The part of a delivered status that names its echo row; never the payload. */
export interface EchoStamp {
  send_id: string;
  correlationId: string;
  matched_row: MatchedRow;
}

export function echoStampOf(status: ChatSendStatus): EchoStamp | null {
  if (status.state !== "delivered" || !status.correlationId || status.matched_row == null) return null;
  return { send_id: status.send_id, correlationId: status.correlationId, matched_row: status.matched_row };
}

/** Delivered sends whose echo row has not reached the window yet: the host emits the status ahead of the chunk
 *  that carries the row, so the chunk stamps it locally instead of re-reading the ledger. */
export interface PendingEchoStamps {
  remember(stamp: EchoStamp): void;
  forget(sendId: string): void;
  /** Pending stamps whose echo row is among `rows`, a row without its own session belonging to `ownerSessionId`. */
  landedIn(rows: readonly NormalizedChatMessage[], ownerSessionId: string | null): EchoStamp[];
  readonly size: number;
}

const PENDING_ECHO_STAMP_LIMIT = 16;

export function createPendingEchoStamps(limit = PENDING_ECHO_STAMP_LIMIT): PendingEchoStamps {
  const pending = new Map<string, EchoStamp>();
  return {
    remember(stamp) {
      pending.delete(stamp.send_id);
      pending.set(stamp.send_id, stamp);
      if (pending.size > limit) pending.delete(pending.keys().next().value!);
    },
    forget(sendId) {
      pending.delete(sendId);
    },
    landedIn(rows, ownerSessionId) {
      const landed: EchoStamp[] = [];
      if (pending.size === 0) return landed;
      for (const row of rows) {
        if (!isUserAuthored(row)) continue;
        const session = row.sourceSessionId ?? ownerSessionId ?? undefined;
        const owned = row.sourceSessionId === session ? row : { ...row, sourceSessionId: session };
        for (const stamp of pending.values()) if (matchesMatchedRow(owned, stamp.matched_row)) landed.push(stamp);
      }
      return landed;
    },
    get size() {
      return pending.size;
    },
  };
}
