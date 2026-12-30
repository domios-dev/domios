interface TimedSlot {
  slot: number;
  at: number;
}

interface TimeSlots {
  lastSlot: number;
  maxTime: number;
  left?: TimeSlots;
  right?: TimeSlots;
}

function indexSlots(slots: readonly TimedSlot[], start: number, end: number): TimeSlots {
  if (end - start === 1) return { lastSlot: slots[start].slot, maxTime: slots[start].at };
  const middle = start + Math.floor((end - start) / 2);
  const left = indexSlots(slots, start, middle);
  const right = indexSlots(slots, middle, end);
  return { lastSlot: right.lastSlot, maxTime: Math.max(left.maxTime, right.maxTime), left, right };
}

function firstLaterSlot(index: TimeSlots, floor: number, at: number, inclusive: boolean): number | undefined {
  if (index.lastSlot < floor || (inclusive ? index.maxTime < at : index.maxTime <= at)) return undefined;
  if (!index.left || !index.right) return index.lastSlot;
  return firstLaterSlot(index.left, floor, at, inclusive) ?? firstLaterSlot(index.right, floor, at, inclusive);
}

export function indexTranscriptTimeSlots(slots: readonly TimedSlot[], inclusive = false): (floor: number, at: number) => number {
  const index = slots.length > 0 ? indexSlots(slots, 0, slots.length) : undefined;
  return (floor, at) => (index && firstLaterSlot(index, floor, at, inclusive)) ?? Number.POSITIVE_INFINITY;
}
