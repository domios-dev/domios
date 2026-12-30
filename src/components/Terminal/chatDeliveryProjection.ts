import { normalizeChatText, pendingSendPosition, timestampMs, type NormalizedChatMessage, type SendEcho } from "@codeterm/chat-core";
import { ACTIVE_TURN_HOLD, QUEUED_IN_TURN, deliveryState, hostRowOfOtherSend, sendForRow, sendMatchesRow, waitsOnHost, type DeliverySend, type DeliveryState, type HostSendLedger } from "./chatDeliveryModel";
import type { EnrichedChatEntry } from "./chatEnrichment";

export interface DeliveryProjectionMemory {
  key: string;
  seen: Set<string>;
  queued: Set<string>;
  /** Turn ends observed while each queued send waited. */
  turnEnds: Map<string, number>;
  turnRunning: boolean;
  /** Sends whose wait behind a turn ended; they keep their send-time slot. */
  released: Set<string>;
  /** Attempt timestamp (`retriedAtMs ?? sentAtMs`) that was released, so only a new retry or host hold re-queues it. */
  releasedAttempt: Map<string, number>;
  /** Sends delivered after waiting at the tail: when they were delivered, so they stay where the agent took them
   *  instead of jumping back to their send time above the work that ran while they waited. */
  deliveredAt: Map<string, number>;
  pending: Map<string, EnrichedChatEntry>;
  completedTurns: number;
  handoffs: Map<string, { before?: string; after?: string; index: number; completedTurns: number }>;
  /** Re-keyed entries reused across renders while their source entry and attachment names stay identical. */
  stabilized: Map<string, { source: EnrichedChatEntry; namesKey: string; entry: EnrichedChatEntry }>;
}

export function createDeliveryProjectionMemory(key: string): DeliveryProjectionMemory {
  return { key, seen: new Set(), queued: new Set(), turnEnds: new Map(), turnRunning: false, released: new Set(), releasedAttempt: new Map(), deliveredAt: new Map(), pending: new Map(), completedTurns: 0, handoffs: new Map(), stabilized: new Map() };
}

// The turn it queued behind ends first; queued input is submitted then, so only a
// following turn that also ends without its echo proves its row is not coming here.
const TURN_ENDS_BEFORE_UNECHOED_RELEASE = 2;

function tailWaitEnded(send: DeliverySend, state: DeliveryState, turnEnds: number): boolean {
  return Boolean(send.dismissed) || send.echo != null || state === "failed"
    // A host-settled uncertain verdict (e.g. agent_may_have_read on Stop) will not echo later; return it to send time now.
    || (state === "uncertain" && Boolean(send.status?.error))
    // A routed send still held (behind the turn, or waiting for a tool boundary or idle) keeps its place at the tail.
    || (Boolean(send.status?.system_send) && state !== "queued" && (state === "delivered" || send.status?.pending_reason !== ACTIVE_TURN_HOLD))
    || (state === "delivered" && (send.matchedRow ?? send.status?.matched_row)?.source.record.kind === "structured")
    || ((state === "sending" || state === "uncertain" || state === "delivered") && turnEnds >= TURN_ENDS_BEFORE_UNECHOED_RELEASE);
}

/** True when the session's loaded window has moved past the row this send waited behind (e.g. phone resumed a day later). */
function boundaryLeftWindow(send: DeliverySend, committedRows?: readonly NormalizedChatMessage[]): boolean {
  const boundary = send.echoBoundary;
  if (!boundary?.lastRowId || !committedRows?.length) return false;
  let hasOwnSessionRow = false;
  for (const row of committedRows) {
    if (row.sourceSessionId !== boundary.sourceSessionId || row.inheritedFromSessionId != null) continue;
    hasOwnSessionRow = true;
    if (row.id === boundary.lastRowId || row.sourceMessageId === boundary.lastRowId) return false;
  }
  return hasOwnSessionRow;
}

/** Sends drawn after the running turn's output. Only input the host still holds, or that this window
 *  sent and is still in flight, joins, so a reload never pins an old send to the tail; one that fails, or stays
 *  unconfirmed after the turn that should have taken it, moves once to its send time and stays there. */
export function queuedDeliveryIds(
  sends: readonly DeliverySend[],
  turnRunning: boolean,
  memory: DeliveryProjectionMemory,
  nowMs = Date.now(),
  ledger?: HostSendLedger,
  committedRows?: readonly NormalizedChatMessage[],
): ReadonlySet<string> {
  const current = new Set(sends.map(send => send.id));
  const turnEnded = memory.turnRunning && !turnRunning;
  if (turnEnded) memory.completedTurns += 1;
  memory.turnRunning = turnRunning;
  for (const id of memory.queued) if (!current.has(id)) memory.queued.delete(id);
  for (const id of memory.turnEnds.keys()) if (!memory.queued.has(id)) memory.turnEnds.delete(id);
  for (const id of memory.released) if (!current.has(id)) { memory.released.delete(id); memory.releasedAttempt.delete(id); }
  for (const id of memory.deliveredAt.keys()) if (!current.has(id)) memory.deliveredAt.delete(id);
  for (const send of sends) {
    const state = deliveryState(send);
    const attempt = send.retriedAtMs ?? send.sentAtMs;
    if (memory.released.has(send.id)) {
      const retried = memory.releasedAttempt.get(send.id) !== attempt;
      if (state === "queued" || (state === "sending" && retried)) {
        memory.released.delete(send.id);
        memory.releasedAttempt.delete(send.id);
        memory.deliveredAt.delete(send.id);
        memory.seen.delete(send.id);
      } else continue;
    }
    const waiting = waitsOnHost(send, ledger);
    const waitingInTurn = send.status?.state === "written" && send.status.pending_reason === QUEUED_IN_TURN
      && (ledger === undefined || ledger.get(send.status.send_id)?.state === "written");
    const systemSend = Boolean(send.status?.system_send);
    if (waiting || waitingInTurn || (!systemSend && !send.restored && !memory.seen.has(send.id) && state === "sending" && (turnRunning || send.wasHeld))) memory.queued.add(send.id);
    // Not a release: the ledger may still be loading and vouch for this hold on its next read.
    if (state === "queued" && !waiting) memory.queued.delete(send.id);
    if (!memory.queued.has(send.id)) continue;
    const turnEnds = waiting ? 0 : (memory.turnEnds.get(send.id) ?? 0) + (turnEnded ? 1 : 0);
    const staleWait = !waiting && (
      ((state === "sending" || state === "uncertain" || state === "delivered") && turnEnds >= TURN_ENDS_BEFORE_UNECHOED_RELEASE)
      || (!waitingInTurn && (state === "delivered" || state === "uncertain") && boundaryLeftWindow(send, committedRows))
    );
    if (tailWaitEnded(send, state, turnEnds) || staleWait) {
      memory.queued.delete(send.id);
      memory.turnEnds.delete(send.id);
      memory.released.add(send.id);
      memory.releasedAttempt.set(send.id, attempt);
      if (state === "delivered" && !staleWait && !systemSend) memory.deliveredAt.set(send.id, nowMs);
    } else memory.turnEnds.set(send.id, turnEnds);
  }
  memory.seen = current;
  return memory.queued;
}

export function rowMatchesSendOrEcho(row: NormalizedChatMessage, send: DeliverySend, sends: readonly DeliverySend[] = []): boolean {
  if (row.id === send.id || row.sourceMessageId === send.id) return true;
  if (row.type !== "user" && row.type !== "local_command") return false;
  if (sendMatchesRow(send, row, sends)) return true;
  if (hostRowOfOtherSend(sends, send, row)) return false;
  if (send.matchedRow || !send.echo || row.type !== "user" || row.inheritedFromSessionId != null) return false;
  const source = send.echoBoundary?.sourceSessionId;
  return source != null && row.sourceSessionId === source
    && send.echo.timestampMs === timestampMs(row.timestamp)
    && send.echo.content === normalizeChatText(row.content).toLowerCase();
}

/** Collects send ids whose real or echoed rows sit outside `[sliceStart, sliceEnd)` so bounded
 *  projection never re-splices a duplicate bubble from `memory.pending`. */
export function outsideSliceSendIds(
  messages: readonly NormalizedChatMessage[],
  sliceStart: number,
  sliceEnd: number,
  sends: readonly DeliverySend[],
  echoes: ReadonlyMap<string, SendEcho>,
  memory: DeliveryProjectionMemory,
  baseOutside: ReadonlySet<string>,
  matchRow: (row: NormalizedChatMessage, send: DeliverySend, sends: readonly DeliverySend[]) => boolean = rowMatchesSendOrEcho,
): ReadonlySet<string> {
  if (memory.pending.size === 0 || (sliceStart <= 0 && sliceEnd >= messages.length)) {
    return baseOutside;
  }
  const pendingSends: DeliverySend[] = [];
  for (const send of sends) {
    if (!baseOutside.has(send.id) && memory.pending.has(send.id)) {
      pendingSends.push({ ...send, echo: send.echo ?? echoes.get(send.id) });
    }
  }
  if (pendingSends.length === 0) return baseOutside;
  const boundedStart = Math.max(0, sliceStart);
  const boundedEnd = Math.min(messages.length, sliceEnd);
  // Check the bounded slice first so active/queued tail sends never scan an unprojected prefix.
  for (let index = boundedStart; index < boundedEnd && pendingSends.length > 0; index += 1) {
    const row = messages[index];
    for (let s = pendingSends.length - 1; s >= 0; s -= 1) {
      if (matchRow(row, pendingSends[s], sends)) pendingSends.splice(s, 1);
    }
  }
  if (pendingSends.length === 0) return baseOutside;
  let result: Set<string> | null = null;
  const checkRange = (from: number, to: number) => {
    for (let index = from; index < to && pendingSends.length > 0; index += 1) {
      const row = messages[index];
      for (let s = pendingSends.length - 1; s >= 0; s -= 1) {
        if (matchRow(row, pendingSends[s], sends)) {
          result ??= new Set(baseOutside);
          result.add(pendingSends[s].id);
          pendingSends.splice(s, 1);
        }
      }
    }
  };
  if (boundedStart > 0) checkRange(0, boundedStart);
  if (boundedEnd < messages.length) checkRange(boundedEnd, messages.length);
  return result ?? baseOutside;
}

export function stableDeliveryEntries(
  entries: readonly EnrichedChatEntry[], sends: readonly DeliverySend[], echoes: ReadonlyMap<string, SendEcho>, memory: DeliveryProjectionMemory,
  outside: ReadonlySet<string> = new Set(),
): EnrichedChatEntry[] {
  if (sends.length === 0 && memory.pending.size === 0 && memory.stabilized.size === 0) {
    return entries as EnrichedChatEntry[];
  }
  const reconciled = sends.map(send => ({ ...send, echo: send.echo ?? echoes.get(send.id) }));
  const existingIds = new Set(entries.map(entry => entry.msg.id));
  const present = new Set<string>();
  const rows = entries.map((entry, index) => {
    if (entry.msg.type !== "user" && entry.msg.type !== "local_command") return entry;
    const send = sendForRow(reconciled, entry.msg) ?? reconciled.find(candidate => {
      if (present.has(candidate.id) || candidate.matchedRow || !candidate.echo || entry.msg.type !== "user" || entry.msg.inheritedFromSessionId != null) return false;
      const source = candidate.echoBoundary?.sourceSessionId;
      return source != null && entry.msg.sourceSessionId === source
        && candidate.echo.timestampMs === timestampMs(entry.msg.timestamp)
        && candidate.echo.content === normalizeChatText(entry.msg.content).toLowerCase();
    });
    // An existing owner keeps its key; other rows of one record keep their own identities.
    if (send && entry.msg.id !== send.id && existingIds.has(send.id)) return entry;
    if (!send || present.has(send.id)) return entry;
    present.add(send.id);
    const names = Object.values(send.draft?.capsules ?? {}).filter(capsule => capsule.path && capsule.displayName)
      .map(capsule => [capsule.path, capsule.displayName!] as const);
    const namesKey = names.length ? JSON.stringify(names) : "";
    let stable: EnrichedChatEntry;
    if (entry.msg.id === send.id && !names.length) {
      stable = entry;
      memory.stabilized.delete(send.id);
    } else {
      const prior = memory.stabilized.get(send.id);
      if (prior && prior.source === entry && prior.namesKey === namesKey) {
        stable = prior.entry;
      } else {
        const msg = { ...entry.msg, id: send.id,
          sourceMessageId: entry.msg.sourceMessageId ?? entry.msg.id, ...(names.length ? { attachmentNames: Object.fromEntries(names) } : {}) };
        stable = { ...entry, msg, item: { kind: "message" as const, message: msg } };
        memory.stabilized.set(send.id, { source: entry, namesKey, entry: stable });
      }
    }
    if (send.status?.system_send) {
      if (deliveryState(send) !== "delivered") {
        memory.pending.set(send.id, stable);
        memory.handoffs.set(send.id, { before: entries[index - 1]?.msg.id, after: entries[index + 1]?.msg.id,
          index, completedTurns: memory.completedTurns });
      } else {
        memory.pending.delete(send.id);
        memory.handoffs.delete(send.id);
      }
    } else if (entry.msg.id === send.id && entry.msg.sourceMessageId == null) memory.pending.set(send.id, stable);
    else memory.pending.delete(send.id);
    return stable;
  });
  for (const id of memory.stabilized.keys()) {
    if (!present.has(id)) memory.stabilized.delete(id);
  }
  const byId = new Map(reconciled.map(send => [send.id, send]));
  for (const id of memory.handoffs.keys()) if (!memory.pending.has(id)) memory.handoffs.delete(id);
  for (const [id, entry] of memory.pending) {
    const send = byId.get(id);
    const handoff = memory.handoffs.get(id);
    const awaitingRow = send?.status?.system_send && deliveryState(send) === "delivered"
      && handoff && handoff.completedTurns === memory.completedTurns;
    if (!send || send.dismissed || (outside.has(id) && !awaitingRow)) {
      memory.pending.delete(id); memory.handoffs.delete(id); continue;
    }
    if (present.has(id)) continue;
    if (send.status?.system_send && deliveryState(send) === "delivered") {
      if (awaitingRow && handoff) {
        const after = rows.findIndex(row => row.msg.id === handoff.after);
        const before = rows.findIndex(row => row.msg.id === handoff.before);
        const index = after >= 0 ? after : before >= 0 ? before + 1 : Math.min(handoff.index, rows.length);
        rows.splice(index, 0, entry);
        continue;
      }
      memory.pending.delete(id);
      memory.handoffs.delete(id);
      continue;
    }
    if (echoes.has(id) && entries.some(entry => sendMatchesRow(send, entry.msg, reconciled))) {
      memory.pending.delete(id);
      continue;
    }
    const members = rows.map(entry => {
      if (entry.item.kind === "message") return [];
      const event = entry.item.event;
      return (event.toolRun?.members ?? event.stream?.members ?? event.editRun ?? event.commandBatch ?? []).map(member => member.message);
    });
    const index = pendingSendPosition(rows.map(row => row.msg), send, members);
    rows.splice(index, 0, entry);
  }
  return rows;
}
