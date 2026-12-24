import type { NormalizedChatMessage, TimelineItem } from "@codeterm/chat-core";
import { classifyRuntimeFailureRow, isSuccessfulAssistantOutput } from "@codeterm/chat-ui/runtimeFailureCollapse";
import { CHAT_PAGE_SIZE } from "./chatPagingModel";
import {
  rekeyedChatWindowAnchor,
  timelineItemKey,
  type ChatWindowAnchorIdentity,
} from "./chatWindow";

/** Small transcripts below this raw count project directly in one pass with zero slicing overhead. */
export const SMALL_TRANSCRIPT_RAW_LIMIT = 240;

const MAX_START_BOUNDARY_WALK = 256;
const MAX_END_BOUNDARY_WALK = 64;
const MAX_EXPANSION_ROUNDS = 10;

export interface ProjectedWindowEntry {
  msg: NormalizedChatMessage;
  item: TimelineItem;
}

export interface BoundedSliceProjection<TEntry extends ProjectedWindowEntry> {
  entries: TEntry[];
  leadingGap: NormalizedChatMessage | null;
}

export interface BoundedChatWindowResult<
  TEntry extends ProjectedWindowEntry,
  TProjection extends BoundedSliceProjection<TEntry> = BoundedSliceProjection<TEntry>,
> {
  projection: TProjection;
  leadingGap: NormalizedChatMessage | null;
  sliceStart: number;
  sliceEnd: number;
  unprojectedOlderCount: number;
  unprojectedNewerCount: number;
}

function stripSegmentSuffix(key: string): string {
  const match = /-segment-\d+$/.exec(key);
  return match ? key.slice(0, match.index) : key;
}

function matchesExactAnchor(msg: NormalizedChatMessage, anchorKey: string, baseKey: string): boolean {
  return msg.id === anchorKey
    || msg.sourceMessageId === anchorKey
    || (baseKey !== anchorKey && (msg.id === baseKey || msg.sourceMessageId === baseKey));
}

function matchesIdentityAnchor(msg: NormalizedChatMessage, identity: ChatWindowAnchorIdentity): boolean {
  const sourceId = msg.sourceMessageId ?? msg.id;
  if (sourceId === identity.sourceId || msg.id === identity.sourceId) return true;
  return identity.correlationId != null && msg.correlationId === identity.correlationId;
}

/** Searches backwards from the tail so recent/tail anchors resolve in O(distance from tail).
 *  Prefers an exact `anchorKey` match over a fallback `identity` match. */
export function findRawAnchorIndex(
  messages: readonly NormalizedChatMessage[],
  anchorKey: string | null,
  identity: ChatWindowAnchorIdentity | null,
): number {
  if (anchorKey != null) {
    const baseKey = stripSegmentSuffix(anchorKey);
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (matchesExactAnchor(messages[index], anchorKey, baseKey)) return index;
    }
  }
  if (identity != null) {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (matchesIdentityAnchor(messages[index], identity)) return index;
    }
  }
  return -1;
}

function isToolGroupRow(msg: NormalizedChatMessage): boolean {
  return msg.type === "tool_call"
    || msg.type === "tool_result"
    || msg.type === "tool_flow"
    || msg.type === "thinking";
}

/** Walks `candidateStart` backward to a clean turn/group/failure-streak boundary so bounded
 *  slicing never splits a tool pair, tool flow, owner-stop echo, or runtime failure streak. */
export function alignRawSliceStart(
  messages: readonly NormalizedChatMessage[],
  candidateStart: number,
  minStart = 0,
): number {
  let start = Math.max(minStart, Math.min(candidateStart, messages.length));
  if (start <= minStart || start >= messages.length) return start;
  const floor = Math.max(minStart, start - MAX_START_BOUNDARY_WALK);

  while (start > floor) {
    const curr = messages[start];
    const prev = messages[start - 1];
    if (curr.type === "tool_result") {
      start -= 1;
      continue;
    }
    if (isToolGroupRow(curr) && (isToolGroupRow(prev) || (curr.toolFlowId != null && prev.toolFlowId === curr.toolFlowId))) {
      start -= 1;
      continue;
    }
    if (classifyRuntimeFailureRow(curr) != null && !isSuccessfulAssistantOutput(prev)) {
      start -= 1;
      continue;
    }
    if (curr.type === "assistant" && prev.systemSubtype === "turn_stop_reason") {
      start -= 1;
      continue;
    }
    break;
  }
  return start;
}

/** Walks `candidateEnd` forward past an open tool_result or active failure streak at the edge. */
export function alignRawSliceEnd(
  messages: readonly NormalizedChatMessage[],
  candidateEnd: number,
): number {
  let end = Math.max(0, Math.min(candidateEnd, messages.length));
  if (end <= 0 || end >= messages.length) return end;
  const ceiling = Math.min(messages.length, end + MAX_END_BOUNDARY_WALK);

  while (end < ceiling) {
    const prev = messages[end - 1];
    const next = messages[end];
    if (next.type === "tool_result") {
      end += 1;
      continue;
    }
    if (prev.toolFlowId != null && next.toolFlowId === prev.toolFlowId && isToolGroupRow(next)) {
      end += 1;
      continue;
    }
    if (classifyRuntimeFailureRow(prev) != null && classifyRuntimeFailureRow(next) != null) {
      end += 1;
      continue;
    }
    break;
  }
  return end;
}

function findEntryAnchorIndex<TEntry extends ProjectedWindowEntry>(
  entries: readonly TEntry[],
  anchorKey: string | null,
  identity: ChatWindowAnchorIdentity | null,
): number {
  if (entries.length === 0) return -1;
  const items = entries.map((entry) => entry.item);
  if (anchorKey != null) {
    for (let index = items.length - 1; index >= 0; index -= 1) {
      if (timelineItemKey(items[index]) === anchorKey) return index;
    }
  }
  const resolved = (identity && rekeyedChatWindowAnchor(items, identity))
    ?? (anchorKey != null ? rekeyedChatWindowAnchor(items, { sourceId: anchorKey }) : null);
  if (resolved == null) return -1;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (timelineItemKey(items[index]) === resolved) return index;
  }
  return -1;
}

/** Projects only the bounded raw slice needed for the visible window plus one page of paging
 *  headroom, keeping chat open/switch cost O(windowSize) regardless of transcript backlog size. */
export function projectBoundedChatWindow<
  TEntry extends ProjectedWindowEntry,
  TProjection extends BoundedSliceProjection<TEntry>,
>({
  messages,
  windowSize,
  olderHeadroom = CHAT_PAGE_SIZE,
  newerHeadroom = CHAT_PAGE_SIZE,
  followTail,
  anchorKey,
  startIdentity,
  endIdentity,
  projectSlice,
}: {
  messages: readonly NormalizedChatMessage[];
  windowSize: number;
  olderHeadroom?: number;
  newerHeadroom?: number;
  followTail: boolean;
  anchorKey: string | null;
  startIdentity: ChatWindowAnchorIdentity | null;
  endIdentity: ChatWindowAnchorIdentity | null;
  projectSlice: (
    rawSlice: NormalizedChatMessage[],
    includesLeadingGap: boolean,
    sliceStart: number,
    sliceEnd: number,
  ) => TProjection;
}): BoundedChatWindowResult<TEntry, TProjection> {
  const len = messages.length;
  const rawLeadingGap = len > 0 && messages[0].timelineMarker?.kind === "history_gap" ? messages[0] : null;
  const contentStart = rawLeadingGap ? 1 : 0;

  if (len <= SMALL_TRANSCRIPT_RAW_LIMIT) {
    const projection = projectSlice(messages as NormalizedChatMessage[], true, 0, len);
    return {
      projection,
      leadingGap: projection.leadingGap,
      sliceStart: 0,
      sliceEnd: len,
      unprojectedOlderCount: 0,
      unprojectedNewerCount: 0,
    };
  }

  // Deep-history mode: anchored at an explicit end row with bounded older and newer headroom.
  if (!followTail && anchorKey != null) {
    const rawEndIdx = findRawAnchorIndex(messages, anchorKey, endIdentity);
    if (rawEndIdx >= contentStart) {
      const neededBefore = windowSize + olderHeadroom;
      const neededAfter = newerHeadroom;
      let beforeBudget = Math.max(neededBefore * 2, 256);
      let afterBudget = Math.max(neededAfter * 2, 160);
      let rawStart = contentStart;
      let rawEnd = len;
      let projection!: TProjection;
      for (let round = 0; round < MAX_EXPANSION_ROUNDS; round += 1) {
        const alignedStart = alignRawSliceStart(messages, Math.max(contentStart, rawEndIdx + 1 - beforeBudget), contentStart);
        rawStart = alignedStart <= contentStart ? 0 : alignedStart;
        rawEnd = alignRawSliceEnd(messages, Math.min(len, rawEndIdx + 1 + afterBudget));
        projection = projectSlice(
          rawStart === 0 && rawEnd === len ? (messages as NormalizedChatMessage[]) : messages.slice(rawStart, rawEnd),
          rawStart === 0,
          rawStart,
          rawEnd,
        );
        const anchorEntryIdx = findEntryAnchorIndex(projection.entries, anchorKey, endIdentity);
        const entriesBefore = anchorEntryIdx >= 0 ? anchorEntryIdx + 1 : projection.entries.length;
        const entriesAfter = anchorEntryIdx >= 0 ? projection.entries.length - anchorEntryIdx - 1 : 0;
        const needMoreBefore = entriesBefore < neededBefore && rawStart > 0;
        const needMoreAfter = entriesAfter < neededAfter && rawEnd < len;
        if (!needMoreBefore && !needMoreAfter) break;
        if (needMoreBefore) beforeBudget *= 2;
        if (needMoreAfter) afterBudget *= 2;
      }
      return {
        projection,
        leadingGap: rawStart === 0 ? projection.leadingGap : rawLeadingGap,
        sliceStart: rawStart,
        sliceEnd: rawEnd,
        unprojectedOlderCount: Math.max(0, rawStart - contentStart),
        unprojectedNewerCount: len - rawEnd,
      };
    }
    // Anchors inside expanded leading-gap archive pages live in projectSlice(rawStart=0), not in raw `messages`.
    if (rawLeadingGap != null) {
      let afterBudget = Math.max(newerHeadroom * 2, 160);
      let rawEnd = len;
      let projection!: TProjection;
      let anchorEntryIdx = -1;
      for (let round = 0; round < MAX_EXPANSION_ROUNDS; round += 1) {
        rawEnd = alignRawSliceEnd(messages, Math.min(len, contentStart + afterBudget));
        projection = projectSlice(
          rawEnd === len ? (messages as NormalizedChatMessage[]) : messages.slice(0, rawEnd),
          true,
          0,
          rawEnd,
        );
        anchorEntryIdx = findEntryAnchorIndex(projection.entries, anchorKey, endIdentity);
        if (anchorEntryIdx < 0) break;
        const entriesAfter = projection.entries.length - anchorEntryIdx - 1;
        if (entriesAfter >= newerHeadroom || rawEnd >= len) break;
        afterBudget *= 2;
      }
      if (anchorEntryIdx >= 0) {
        return {
          projection,
          leadingGap: projection.leadingGap,
          sliceStart: 0,
          sliceEnd: rawEnd,
          unprojectedOlderCount: 0,
          unprojectedNewerCount: len - rawEnd,
        };
      }
    }
  }

  // Detached tail-reaching mode: start row stays pinned while arrivals append at the tail.
  if (!followTail && anchorKey == null && startIdentity != null) {
    const rawStartIdx = findRawAnchorIndex(messages, startIdentity.sourceId, startIdentity);
    if (rawStartIdx >= contentStart) {
      let headroomBudget = Math.max(olderHeadroom * 2, 160);
      let rawStart = contentStart;
      let projection!: TProjection;
      for (let round = 0; round < MAX_EXPANSION_ROUNDS; round += 1) {
        const alignedStart = alignRawSliceStart(messages, Math.max(contentStart, rawStartIdx - headroomBudget), contentStart);
        rawStart = alignedStart <= contentStart ? 0 : alignedStart;
        projection = projectSlice(
          rawStart === 0 ? (messages as NormalizedChatMessage[]) : messages.slice(rawStart, len),
          rawStart === 0,
          rawStart,
          len,
        );
        const startEntryIdx = findEntryAnchorIndex(projection.entries, startIdentity.sourceId, startIdentity);
        if (startEntryIdx >= olderHeadroom || rawStart === 0) break;
        headroomBudget *= 2;
      }
      return {
        projection,
        leadingGap: rawStart === 0 ? projection.leadingGap : rawLeadingGap,
        sliceStart: rawStart,
        sliceEnd: len,
        unprojectedOlderCount: Math.max(0, rawStart - contentStart),
        unprojectedNewerCount: 0,
      };
    }
    if (rawLeadingGap != null) {
      const projection = projectSlice(messages as NormalizedChatMessage[], true, 0, len);
      if (findEntryAnchorIndex(projection.entries, startIdentity.sourceId, startIdentity) >= 0) {
        return {
          projection,
          leadingGap: projection.leadingGap,
          sliceStart: 0,
          sliceEnd: len,
          unprojectedOlderCount: 0,
          unprojectedNewerCount: 0,
        };
      }
    }
  }

  // Tail mode (default on chat open/switch): project only the latest tail window + 1 page headroom.
  const targetCount = windowSize + olderHeadroom;
  let rawBudget = Math.max(targetCount * 2, 256);
  let rawStart = contentStart;
  let projection!: TProjection;
  for (let round = 0; round < MAX_EXPANSION_ROUNDS; round += 1) {
    const alignedStart = alignRawSliceStart(messages, Math.max(contentStart, len - rawBudget), contentStart);
    rawStart = alignedStart <= contentStart ? 0 : alignedStart;
    projection = projectSlice(
      rawStart === 0 ? (messages as NormalizedChatMessage[]) : messages.slice(rawStart, len),
      rawStart === 0,
      rawStart,
      len,
    );
    if (projection.entries.length >= targetCount || rawStart === 0) break;
    rawBudget *= 2;
  }
  return {
    projection,
    leadingGap: rawStart === 0 ? projection.leadingGap : rawLeadingGap,
    sliceStart: rawStart,
    sliceEnd: len,
    unprojectedOlderCount: Math.max(0, rawStart - contentStart),
    unprojectedNewerCount: 0,
  };
}
