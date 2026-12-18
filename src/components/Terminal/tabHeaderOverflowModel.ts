export const OVERFLOW_ENTER_MARGIN_PX = 1;
export const OVERFLOW_EXIT_MARGIN_PX = 3;

export interface HeaderOverflowFitInput {
  chipWidths: readonly number[];
  availableWidth: number;
  triggerWidth: number;
  gap: number;
  overflowing: boolean;
}

export function computeHeaderOverflowHidden({
  chipWidths,
  availableWidth,
  triggerWidth,
  gap,
  overflowing,
}: HeaderOverflowFitInput): ReadonlySet<number> {
  const safeGap = Math.max(0, gap);
  const safeAvailable = Math.max(0, availableWidth);
  const safeTrigger = Math.max(0, triggerWidth);

  let positiveCount = 0;
  let totalWidth = 0;
  for (const width of chipWidths) {
    if (!(width > 0)) continue;
    if (positiveCount > 0) totalWidth += safeGap;
    totalWidth += width;
    positiveCount += 1;
  }

  if (positiveCount === 0) return new Set();

  const margin = overflowing ? OVERFLOW_EXIT_MARGIN_PX : OVERFLOW_ENTER_MARGIN_PX;
  if (totalWidth <= safeAvailable - margin) return new Set();

  const rowLimit = Math.max(0, Math.min(safeAvailable - safeTrigger, safeAvailable - margin));
  const hidden = new Set<number>();
  let used = 0;
  let visibleCount = 0;
  for (let index = 0; index < chipWidths.length; index += 1) {
    const width = chipWidths[index];
    if (!(width > 0)) continue;
    const nextUsed = visibleCount === 0 ? width : used + safeGap + width;
    if (hidden.size === 0 && nextUsed <= rowLimit) {
      used = nextUsed;
      visibleCount += 1;
    } else {
      hidden.add(index);
    }
  }
  return hidden;
}
