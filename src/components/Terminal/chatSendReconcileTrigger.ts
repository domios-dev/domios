import { matchesMatchedRow, type NormalizedChatMessage } from "@codeterm/chat-core";
import { awaitsTranscriptEcho, type DeliverySend } from "./chatDeliveryModel";
import type { ChatSendStatus } from "./chatSendStatus";

/** A streamed chunk changes a tracked send only by carrying its echo while one still awaits it; the host
 *  announces every other ledger change itself (status, queue and dismissal events). */
export function chunkMayChangeTrackedSend(rows: readonly NormalizedChatMessage[], sends: readonly DeliverySend[]): boolean {
  return rows.some((row) => row.type === "user" || row.type === "local_command") && awaitsTranscriptEcho(sends);
}

export type EchoStampStatus = ChatSendStatus & {
  correlationId: string;
  matched_row: NonNullable<ChatSendStatus["matched_row"]>;
};

export function isEchoStampStatus(status: ChatSendStatus): status is EchoStampStatus {
  return status.state === "delivered" && Boolean(status.correlationId) && status.matched_row != null;
}

/** Delivered sends whose echo row has not reached the window yet: the host emits the status ahead of the chunk
 *  that carries the row, so the chunk stamps it locally instead of re-reading the ledger. */
export interface PendingEchoStamps {
  remember(status: EchoStampStatus): void;
  forget(sendId: string): void;
  /** Pending sends whose echo row is among `rows`, owned by `sourceSessionId` as the transcript reducer owns them. */
  landedIn(rows: readonly NormalizedChatMessage[], sourceSessionId: string | null): EchoStampStatus[];
  readonly size: number;
}

const PENDING_ECHO_STAMP_LIMIT = 256;

export function createPendingEchoStamps(limit = PENDING_ECHO_STAMP_LIMIT): PendingEchoStamps {
  const pending = new Map<string, EchoStampStatus>();
  return {
    remember(status) {
      pending.delete(status.send_id);
      pending.set(status.send_id, status);
      if (pending.size > limit) pending.delete(pending.keys().next().value!);
    },
    forget(sendId) {
      pending.delete(sendId);
    },
    landedIn(rows, sourceSessionId) {
      if (pending.size === 0 || rows.length === 0) return [];
      const owner = sourceSessionId ?? undefined;
      const owned = rows.map((row) => (row.sourceSessionId != null ? row : { ...row, sourceSessionId: owner }));
      return [...pending.values()].filter((status) => owned.some((row) => matchesMatchedRow(row, status.matched_row)));
    },
    get size() {
      return pending.size;
    },
  };
}
