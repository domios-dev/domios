import { timestampMs } from "./time";
import type { SourceRecord } from "./gen/SourceRecord";

/** Identity and ordering fields shared by transcript rows and timestamped host cards. */
export interface TimelineOrderItem {
  id: string;
  timestamp?: string | number | null;
  sourceMessageId?: string;
  sourceSessionId?: string;
  sourceRecord?: SourceRecord;
  seq?: number;
}

interface IndexedItem<T extends TimelineOrderItem> {
  item: T;
  index: number;
  at: number | null;
}

function hasComparableSequence(item: TimelineOrderItem): boolean {
  return item.sourceSessionId != null && item.seq != null && item.sourceRecord?.kind !== "jsonl";
}

function orderTimestampRun<T extends TimelineOrderItem>(items: IndexedItem<T>[]): IndexedItem<T>[] {
  const ordered = items.sort((left, right) => left.at! - right.at! || left.index - right.index);
  let timeStart = 0;
  while (timeStart < ordered.length) {
    let timeEnd = timeStart + 1;
    while (timeEnd < ordered.length && ordered[timeEnd].at === ordered[timeStart].at) timeEnd++;

    let sequenceStart = timeStart;
    while (sequenceStart < timeEnd) {
      const first = ordered[sequenceStart];
      if (!hasComparableSequence(first.item)) {
        sequenceStart++;
        continue;
      }
      let sequenceEnd = sequenceStart + 1;
      while (sequenceEnd < timeEnd) {
        const next = ordered[sequenceEnd];
        if (next.item.sourceSessionId !== first.item.sourceSessionId || !hasComparableSequence(next.item)) break;
        sequenceEnd++;
      }
      const sequenceRun = ordered.slice(sequenceStart, sequenceEnd).sort((left, right) =>
        left.item.seq! - right.item.seq! || left.index - right.index,
      );
      sequenceRun.forEach((item, offset) => { ordered[sequenceStart + offset] = item; });
      sequenceStart = sequenceEnd;
    }
    timeStart = timeEnd;
  }
  return ordered;
}

/** Sort timestamped runs independently so untimed rows keep their source boundary. */
export function orderTimelineItems<T extends TimelineOrderItem>(items: readonly T[]): T[] {
  const len = items.length;
  if (len <= 1) return [...items];
  const times = new Array<number | null>(len);
  let needsSort = false;
  let prevAt: number | null = null;
  for (let index = 0; index < len; index += 1) {
    const at = timestampMs(items[index].timestamp);
    times[index] = at;
    if (at != null && prevAt != null) {
      if (at < prevAt) {
        needsSort = true;
      } else if (at === prevAt) {
        const prev = items[index - 1];
        const curr = items[index];
        if (
          hasComparableSequence(prev)
          && hasComparableSequence(curr)
          && prev.sourceSessionId === curr.sourceSessionId
          && curr.seq! < prev.seq!
        ) {
          needsSort = true;
        }
      }
    }
    prevAt = at;
  }
  if (!needsSort) return [...items];
  const ordered = items.map((item, index) => ({ item, index, at: times[index] }));
  const result = [...items];
  let start = 0;
  while (start < ordered.length) {
    if (ordered[start].at == null) {
      start++;
      continue;
    }
    let end = start + 1;
    while (end < ordered.length && ordered[end].at != null) end++;
    const run = orderTimestampRun(ordered.slice(start, end));
    run.forEach(({ item }, offset) => { result[start + offset] = item; });
    start = end;
  }
  return result;
}
