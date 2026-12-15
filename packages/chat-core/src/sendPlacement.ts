import { claimedRecordLoaded, sendRow, type ChatSend } from "./sendOrder";
import { timestampMs } from "./time";
import type { NormalizedChatMessage } from "./types";

function finiteTimeMs(value: number | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function rowTimeMs(row: NormalizedChatMessage): number | null {
  return timestampMs(row.timestamp) ?? finiteTimeMs(row.toolStartedAtMs) ?? finiteTimeMs(row.toolCompletedAtMs);
}

function isTurnStart(row: NormalizedChatMessage): boolean {
  return row.type === "user" || row.type === "local_command";
}

function isInterruptedDivider(row: NormalizedChatMessage): boolean {
  return row.type === "system" && (row.systemSubtype === "turn_interrupted" || row.systemSubtype === "turn_aborted");
}

function boundaryFloor(committed: readonly NormalizedChatMessage[], send: ChatSend): number {
  const lastRowId = send.echoBoundary?.lastRowId;
  if (!lastRowId) return 0;
  const session = send.echoBoundary!.sourceSessionId;
  const index = committed.findIndex(row =>
    row.sourceSessionId === session
    && row.inheritedFromSessionId == null
    && (row.id === lastRowId || row.sourceMessageId === lastRowId),
  );
  return index >= 0 ? index + 1 : 0;
}

export function pendingSendPosition(committed: readonly NormalizedChatMessage[], send: ChatSend): number {
  const record = send.matchedRow && claimedRecordLoaded(committed, send.matchedRow) ? send.matchedRow.source.record : undefined;
  const flowAtMs = send.held ? undefined : send.flowAtMs;
  const floor = send.afterTurn ? boundaryFloor(committed, send) : 0;
  let index = record?.kind === "jsonl" ? committed.findIndex(row => {
    const source = row.sourceRecord;
    return row.sourceSessionId === send.matchedRow!.source.source_session_id
      && source?.kind === "jsonl" && source.incarnation === record.incarnation
      && (source.record_start > record.record_start
        || (source.record_start === record.record_start && source.record_row > record.record_row));
  }) : flowAtMs == null ? -1 : committed.findIndex((row, at) => {
    if (at < floor) return false;
    if (record?.kind === "structured" && (row.sourceSessionId !== record.thread_id || row.inheritedFromSessionId != null)) return false;
    const time = rowTimeMs(row);
    return time != null && time > flowAtMs;
  });
  if (index >= 0) {
    if (send.afterTurn && !isInterruptedDivider(committed[index])) {
      while (index < committed.length && !isTurnStart(committed[index])) index += 1;
    }
    return index;
  }
  if (!record || flowAtMs == null) return committed.length;
  // Nothing in the record's own session follows it; rows of a later session still do.
  let after = committed.length - 1;
  while (after >= 0 && committed[after].sourceSessionId !== send.matchedRow!.source.source_session_id) after -= 1;
  const later = committed.findIndex((row, at) => {
    if (at <= after) return false;
    const time = rowTimeMs(row);
    return time != null && time > flowAtMs;
  });
  return later < 0 ? committed.length : later;
}

export function placePendingSends(
  committed: readonly NormalizedChatMessage[],
  pending: readonly ChatSend[],
): NormalizedChatMessage[] {
  const before = new Map<number, NormalizedChatMessage[]>();
  const represented = committed.filter(row => row.inheritedFromSessionId == null && (row.type === "user" || row.type === "local_command"));
  const representedIds = new Set(represented.map(row => row.id));
  const representedTokens = new Set(represented.flatMap(row => row.correlationId ? [row.correlationId] : []));
  const ordered = [...pending].sort((left, right) =>
    (left.flowAtMs ?? left.sentAtMs) - (right.flowAtMs ?? right.sentAtMs) || left.sentAtMs - right.sentAtMs);
  const groups = new Map<string, number[]>();
  ordered.forEach((send, index) => {
    const source = send.matchedRow?.source;
    if (source?.record.kind !== "jsonl") return;
    const key = JSON.stringify([source.source_session_id, source.record.incarnation]);
    const positions = groups.get(key) ?? [];
    positions.push(index);
    groups.set(key, positions);
  });
  for (const positions of groups.values()) {
    const sends = positions.map(index => ordered[index]).sort((left, right) => {
      const a = left.matchedRow!.source.record;
      const b = right.matchedRow!.source.record;
      return a.kind === "jsonl" && b.kind === "jsonl"
        ? a.record_start - b.record_start || a.record_row - b.record_row || left.matchedRow!.ordinal - right.matchedRow!.ordinal : 0;
    });
    positions.forEach((position, index) => { ordered[position] = sends[index]; });
  }
  for (const send of ordered) {
    if (representedIds.has(send.id) || (send.correlationId && representedTokens.has(send.correlationId))) continue;
    const position = pendingSendPosition(committed, send);
    const rows = before.get(position) ?? [];
    rows.push(sendRow(send));
    before.set(position, rows);
  }
  return committed.flatMap((row, index) => [...(before.get(index) ?? []), row])
    .concat(before.get(committed.length) ?? []);
}
