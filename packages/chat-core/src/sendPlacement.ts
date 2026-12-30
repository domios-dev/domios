import { claimedRecordLoaded, sendRow, type ChatSend } from "./sendOrder";
import { timestampMs } from "./time";
import type { NormalizedChatMessage } from "./types";
import { inputFlowPlacement } from "./inputFlowPlacement";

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
  return row.type === "system"
    && (row.systemSubtype === "turn_interrupted" || row.systemSubtype === "turn_aborted");
}

function boundaryFloor(committed: readonly NormalizedChatMessage[], send: ChatSend): { floor: number; anchored: boolean } {
  if (!send.echoBoundary) return { floor: 0, anchored: false };
  const lastRowId = send.echoBoundary.lastRowId;
  if (!lastRowId) return { floor: 0, anchored: true };
  const session = send.echoBoundary.sourceSessionId;
  const index = committed.findIndex(row =>
    row.sourceSessionId === session
    && row.inheritedFromSessionId == null
    && (row.id === lastRowId || row.sourceMessageId === lastRowId),
  );
  return index >= 0 ? { floor: index + 1, anchored: true } : { floor: 0, anchored: false };
}

export function pendingSendPosition(committed: readonly NormalizedChatMessage[], send: ChatSend, members?: readonly (readonly NormalizedChatMessage[])[]): number {
  if (!send.held && !send.neverWritten && send.placement) {
    const slots = new Map(committed.map((row, index) => [row.id, index]));
    const position = inputFlowPlacement(committed, new Set(slots.keys()), slots, members)(
      { ...sendRow(send), sourceSessionId: send.placement.sourceSessionId });
    if (position !== undefined) return position;
  }
  const record = send.matchedRow && claimedRecordLoaded(committed, send.matchedRow) ? send.matchedRow.source.record : undefined;
  const flowAtMs = send.held ? undefined : send.flowAtMs;
  const boundary = send.afterTurn ? boundaryFloor(committed, send) : { floor: 0, anchored: false };
  const floor = boundary.floor;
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
    return time != null && (time > flowAtMs || (send.currentTurn === true && time === flowAtMs));
  });
  if (send.afterTurn === "before_interrupt" || send.afterTurn === "between_interrupts") {
    const start = boundary.anchored ? floor : index;
    if (start >= 0 && start < committed.length) {
      let turnEnd = start;
      const dividers: number[] = [];
      while (turnEnd < committed.length && !isTurnStart(committed[turnEnd])) {
        if (isInterruptedDivider(committed[turnEnd])) dividers.push(turnEnd);
        turnEnd += 1;
      }
      if (send.afterTurn === "before_interrupt") {
        if (dividers.length === 0) return turnEnd;
        if (boundary.anchored || dividers.length === 1 || flowAtMs == null) return dividers[0];
        return dividers.find(at => {
          const time = rowTimeMs(committed[at]);
          return time == null || time >= flowAtMs;
        }) ?? dividers[0];
      }
      if (dividers.length >= 2) return dividers[1];
      return turnEnd;
    }
    return committed.length;
  }
  if (index >= 0) {
    if (send.afterTurn) {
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

function compareSendTimes(left: ChatSend, right: ChatSend): number {
  return (left.flowAtMs ?? left.sentAtMs) - (right.flowAtMs ?? right.sentAtMs) || left.sentAtMs - right.sentAtMs;
}

export function placePendingSends(
  committed: readonly NormalizedChatMessage[],
  pending: readonly ChatSend[],
): NormalizedChatMessage[] {
  const before = new Map<number, NormalizedChatMessage[]>();
  const represented = committed.filter(row => row.inheritedFromSessionId == null && (row.type === "user" || row.type === "local_command"));
  const representedIds = new Set(represented.map(row => row.id));
  const representedTokens = new Set(represented.flatMap(row => row.correlationId ? [row.correlationId] : []));
  const ordered = [...pending].sort(compareSendTimes);
  for (let start = 0; start < ordered.length;) {
    const first = ordered[start];
    let end = start + 1;
    while (first.routed && end < ordered.length && ordered[end].routed && compareSendTimes(first, ordered[end]) === 0) end += 1;
    if (end - start > 1) {
      const run = ordered.slice(start, end).sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
      run.forEach((send, index) => { ordered[start + index] = send; });
    }
    start = end;
  }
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
