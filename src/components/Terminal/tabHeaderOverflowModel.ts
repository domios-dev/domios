export const OVERFLOW_ENTER_MARGIN_PX = 1;
export const OVERFLOW_EXIT_MARGIN_PX = 3;

export interface HeaderOverflowFitInput {
  chipWidths: readonly number[];
  availableWidth: number;
  triggerWidth: number;
  gap: number;
  overflowing: boolean;
  domClipped?: ReadonlySet<number>;
  inFlow?: readonly boolean[];
}

export function computeHeaderOverflowHidden({
  chipWidths,
  availableWidth,
  triggerWidth,
  gap,
  overflowing,
  domClipped,
  inFlow,
}: HeaderOverflowFitInput): ReadonlySet<number> {
  const safeGap = Math.max(0, gap);
  const safeAvailable = Math.max(0, availableWidth);
  const safeTrigger = Math.max(0, triggerWidth);

  let totalWidth = 0;
  let runningWidth = 0;
  let seenInFlow = 0;
  let hasPositive = false;
  let hasDomClipped = false;

  for (let index = 0; index < chipWidths.length; index += 1) {
    const width = chipWidths[index];
    const positive = width > 0;
    const itemInFlow = inFlow ? inFlow[index] === true || positive : positive;
    if (!itemInFlow) continue;
    if (seenInFlow > 0) runningWidth += safeGap;
    if (positive) {
      runningWidth += width;
      totalWidth = runningWidth;
      hasPositive = true;
      if (domClipped?.has(index)) hasDomClipped = true;
    }
    seenInFlow += 1;
  }

  if (!hasPositive) return new Set();

  const margin = overflowing ? OVERFLOW_EXIT_MARGIN_PX : OVERFLOW_ENTER_MARGIN_PX;
  if (totalWidth <= safeAvailable - margin && (overflowing || !hasDomClipped)) {
    return new Set();
  }

  const rowLimit = Math.max(
    0,
    Math.min(safeAvailable - safeTrigger - OVERFLOW_ENTER_MARGIN_PX, safeAvailable - margin),
  );
  const hidden = new Set<number>();
  let used = 0;
  let visibleInFlow = 0;

  for (let index = 0; index < chipWidths.length; index += 1) {
    const width = chipWidths[index];
    const positive = width > 0;
    const itemInFlow = inFlow ? inFlow[index] === true || positive : positive;
    if (!itemInFlow) continue;
    const nextUsed = visibleInFlow === 0 ? (positive ? width : 0) : used + safeGap + (positive ? width : 0);
    if (!positive) {
      used = nextUsed;
      visibleInFlow += 1;
      continue;
    }
    const clippedInDom = domClipped?.has(index) === true;
    if (hidden.size === 0 && !clippedInDom && nextUsed <= rowLimit) {
      used = nextUsed;
      visibleInFlow += 1;
    } else {
      hidden.add(index);
    }
  }
  return hidden;
}
