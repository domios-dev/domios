import type { ChatMsg, NormalizedChatMessage } from "@codeterm/chat-core";
import type { DeliverySend } from "./chatDeliveryModel";

type IdentityRow = Pick<ChatMsg, "id" | "type" | "sourceSessionId" | "sourceRecord" | "runtimeSourceItemId">
  & { sourceMessageId?: string; inheritedFromSessionId?: string | null };
const sourceKey = (session: string, id: string) => JSON.stringify([session, id]);
const receiptKeys = new WeakMap<DeliverySend, readonly string[]>();

export function hostReceiptIdentity(send: DeliverySend): readonly string[] {
  const cached = receiptKeys.get(send);
  if (cached) return cached;
  const keys = [JSON.stringify([send.status?.send_id ?? send.id])];
  const matched = send.status?.matched_row ?? send.matchedRow;
  if (matched?.source.record.kind === "structured" && matched.source.record.thread_id === matched.source.source_session_id) {
    keys.push(sourceKey(matched.source.source_session_id, matched.source.record.item_id));
  } else if (matched?.source.record.kind === "jsonl") {
    const record = matched.source.record;
    keys.push(JSON.stringify([matched.source.source_session_id, "jsonl", record.incarnation, record.record_start, record.record_row]));
  }
  const system = send.status?.system_send;
  const session = system?.placement?.sourceSessionId ?? matched?.source.source_session_id
    ?? send.target?.expectedRecipient?.session_id ?? send.echoBoundary?.sourceSessionId;
  if (system?.runtime_source_item_id && session) keys.push(sourceKey(session, system.runtime_source_item_id));
  receiptKeys.set(send, keys);
  return keys;
}

export function hostRowIdentity(row: IdentityRow, currentSession?: string | null): readonly string[] {
  if ((row.type !== "user" && row.type !== "local_command") || row.inheritedFromSessionId) return [];
  const ids = [...new Set([row.id, row.sourceMessageId, row.runtimeSourceItemId].filter((id): id is string => Boolean(id)))];
  const keys = ids.map(id => JSON.stringify([id]));
  const session = row.sourceSessionId ?? (row.sourceRecord?.kind === "structured" ? row.sourceRecord.thread_id : currentSession);
  if (session && !row.inheritedFromSessionId) {
    for (const id of [...ids, ...(row.runtimeSourceItemId ? [row.runtimeSourceItemId] : [])]) keys.push(sourceKey(session, id));
    if (row.sourceRecord?.kind === "jsonl") {
      const record = row.sourceRecord;
      keys.push(JSON.stringify([session, "jsonl", record.incarnation, record.record_start, record.record_row]));
    }
  }
  return keys;
}

export function hostReceiptsForRow(sends: readonly DeliverySend[], row: IdentityRow, currentSession?: string | null): readonly DeliverySend[] {
  const keys = hostRowIdentity(row, currentSession);
  return sends.filter(candidate => !candidate.dismissed && hostReceiptIdentity(candidate).some(key => keys.includes(key)));
}

export function hostReceiptForRow(sends: readonly DeliverySend[], row: IdentityRow, currentSession?: string | null): DeliverySend | undefined {
  const matches = hostReceiptsForRow(sends, row, currentSession);
  const own = matches.find(send => (send.status?.send_id ?? send.id) === row.id)
    ?? matches.find(send => (send.status?.send_id ?? send.id) === row.sourceMessageId);
  return own ?? (matches.length === 1 ? matches[0] : undefined);
}

export function hostWroteRow(send: DeliverySend, row: NormalizedChatMessage): boolean {
  return hostReceiptForRow([send], row) != null;
}
